// Workflow executor — resumable state machine over an execution row.
// Every node run is persisted to execution_steps before the job is acknowledged,
// so retries resume from the failed node instead of re-running the flow.
import type { WFEdge } from "@autoflow/core";
import { buildScope, resolveConfig } from "@autoflow/core";
import type { WorkflowDefinition, WFNode } from "@autoflow/core";
import type { Db } from "@autoflow/db";
import { credentials, executions, executionSteps } from "@autoflow/db";
import { asc, eq } from "drizzle-orm";
import { REGISTRY, type NodeCtx, type NodeResult } from "./registry.js";

export interface ExecutorDeps {
  db: Db;
  env: Record<string, string>;
  decrypt(sealed: string): Promise<Record<string, unknown>>;
  enqueueDelayed(executionId: string, runAt: Date): Promise<void>;
  assertOwned(executionId: string): Promise<void>;
  idempotencyKey(executionId: string, nodeKey: string): string;
}

interface Cursor { completed?: string[]; frontier?: string[] }

const OUTPUT_CAP = 64 * 1024; // 64 KB per step output (Supabase free tier: 500 MB total)
const MAX_STEPS_DEFAULT = 100;

function capJson(value: unknown): unknown {
  const s = JSON.stringify(value ?? null);
  if (!s || s.length <= OUTPUT_CAP) return value;
  return { _truncated: true, _size: s.length, preview: s.slice(0, OUTPUT_CAP - 200) };
}

export class ExecutionFailed extends Error {
  constructor(message: string) { super(message); this.name = "ExecutionFailed"; }
}

export async function runExecution(deps: ExecutorDeps, executionId: string): Promise<{ status: string }> {
  const { db } = deps;
  const [execution] = await db.select().from(executions).where(eq(executions.id, executionId)).limit(1);
  if (!execution) throw new ExecutionFailed(`execution ${executionId} not found`);
  if (execution.status === "success" || execution.status === "error" || execution.status === "canceled") {
    return { status: execution.status };
  }

  const def = execution.snapshot as WorkflowDefinition;
  const nodeByKey = new Map<string, WFNode>(def.nodes.map((n) => [n.key, n]));
  const edges: WFEdge[] = def.edges;
  const cursor = (execution.cursor ?? {}) as Cursor;
  const completed = new Set(cursor.completed ?? []);
  let frontier: string[] = cursor.frontier?.length ? [...cursor.frontier] : [execution.triggerNode];

  const onError = def.settings?.onError ?? "stop";
  const maxSteps = Math.min(def.settings?.maxSteps ?? MAX_STEPS_DEFAULT, 200);

  // Rebuild prior outputs so $node.<key> works after a resume.
  const nodeOutputs: Record<string, unknown> = {};
  const priorSteps = await db.select().from(executionSteps)
    .where(eq(executionSteps.executionId, executionId)).orderBy(asc(executionSteps.seq));
  for (const s of priorSteps) if (s.status === "success") nodeOutputs[s.nodeKey] = s.output;
  let seq = priorSteps.length;

  await db.update(executions)
    .set({ status: "running", startedAt: execution.startedAt ?? new Date(), updatedAt: new Date() })
    .where(eq(executions.id, executionId));

  const getCredential = async (credentialId: string): Promise<Record<string, unknown> | null> => {
    if (!credentialId) return null;
    const [c] = await db.select().from(credentials).where(eq(credentials.id, credentialId)).limit(1);
    if (!c) return null;
    try { return await deps.decrypt(c.sealed); } catch { return null; }
  };

  for (let i = 0; i < maxSteps; i++) {
    const nodeKey = frontier.shift();
    if (!nodeKey) break;
    if (completed.has(nodeKey)) continue;
    const node = nodeByKey.get(nodeKey);
    if (!node) { completed.add(nodeKey); continue; }

    const handler = REGISTRY[node.type];
    seq++;
    const startedAt = new Date();
    const [step] = await db.insert(executionSteps).values({
      executionId, seq, nodeKey, nodeType: node.type, status: "running",
      input: capJson(execution.payload), startedAt,
    }).onConflictDoUpdate({
      target: [executionSteps.executionId, executionSteps.seq],
      set: { status: "running", startedAt },
    }).returning({ id: executionSteps.id });

    // Upstream items: first completed upstream node that produced output; fallback to payload.
    const upstreamKey = edges.find((e) => e.target === nodeKey && completed.has(e.source) && nodeOutputs[e.source] != null)?.source;
    const items = [upstreamKey ? nodeOutputs[upstreamKey] : execution.payload];

    const ctx: NodeCtx = {
      db, env: deps.env, workspaceId: execution.workspaceId, executionId,
      node, items, nodeOutputs, getCredential,
      idempotencyKey: deps.idempotencyKey(executionId, node.key),
      assertOwned: () => deps.assertOwned(executionId),
      scope: () => buildScope({ json: items[0] ?? {}, nodeOutputs, env: deps.env }),
    };

    let result: NodeResult;
    let failed: string | null = null;
    if (!handler) {
      failed = `no handler registered for node type '${node.type}'`;
      result = { error: failed };
    } else {
      try {
        // Handlers resolve their own config against the scope; resolveConfig here
        // only normalizes expression syntax for logic nodes that need it upfront.
        const config = ["logic.if", "logic.switch", "logic.filter"].includes(node.type)
          ? resolveConfig(node.config ?? {}, ctx.scope())
          : node.config ?? {};
        result = await handler(ctx, config as Record<string, unknown>);
      } catch (e) {
        failed = (e as Error).message;
        result = { error: failed };
      }
    }

    const finishedAt = new Date();
    if (result.error) {
      await db.update(executionSteps).set({
        status: "error", error: { message: result.error }, output: null,
        finishedAt, durationMs: finishedAt.getTime() - startedAt.getTime(),
      }).where(eq(executionSteps.id, step!.id));
      if (onError === "stop") {
        await db.update(executions).set({
          status: "error", error: { node: nodeKey, message: result.error },
          cursor: { completed: [...completed], frontier },
          finishedAt, updatedAt: finishedAt,
        }).where(eq(executions.id, executionId));
        throw new ExecutionFailed(result.error);
      }
      completed.add(nodeKey);
      continue;
    }

    await db.update(executionSteps).set({
      status: "success", output: capJson(result.output ?? null), finishedAt,
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    }).where(eq(executionSteps.id, step!.id));
    nodeOutputs[nodeKey] = result.output ?? null;
    completed.add(nodeKey);

    // Deferred wait: park the execution and schedule a delayed job.
    if (result.waitSeconds && result.waitSeconds > 0) {
      const runAt = new Date(Date.now() + result.waitSeconds * 1000);
      await db.update(executions).set({
        status: "waiting", nextRunAt: runAt,
        cursor: { completed: [...completed], frontier },
        updatedAt: new Date(),
      }).where(eq(executions.id, executionId));
      await deps.enqueueDelayed(executionId, runAt);
      return { status: "waiting" };
    }

    const next = edges
      .filter((e) => e.source === nodeKey && (e.sourcePort ?? "main") === (result.port ?? "main"))
      .map((e) => e.target)
      .filter((k) => !completed.has(k));
    frontier = [...frontier, ...next];

    if (frontier.length === 0) {
      await db.update(executions).set({
        status: "success", finishedAt, updatedAt: finishedAt,
        cursor: { completed: [...completed], frontier: [] },
      }).where(eq(executions.id, executionId));
      return { status: "success" };
    }
    // Persist progress after each node so a retry resumes cleanly.
    await db.update(executions).set({
      cursor: { completed: [...completed], frontier }, updatedAt: new Date(),
    }).where(eq(executions.id, executionId));
  }

  await db.update(executions).set({
    status: "error", error: { message: `step limit (${maxSteps}) exceeded — possible loop` },
    finishedAt: new Date(), updatedAt: new Date(),
  }).where(eq(executions.id, executionId));
  return { status: "error" };
}
