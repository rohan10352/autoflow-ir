import { createHash } from "node:crypto";
import { validateDefinition, type WorkflowDefinition } from "@autoflow/core";
import { executions, jobs, nodes, webhookEvents, workflows, type Db } from "@autoflow/db";
import { and, eq, sql } from "drizzle-orm";
import { enqueueJob, type Database } from "../jobs/queue.js";
import { ApiError, assert } from "../util/validation.js";
import type { Env } from "../env.js";
import { validateWorkflowSafety } from "./workflow-safety.js";
export function capPayload(payload: unknown): Record<string, unknown> {
  const value = payload ?? {};
  assert(value && typeof value === "object" && !Array.isArray(value), "invalid_payload", 400);
  assert(new TextEncoder().encode(JSON.stringify(value)).byteLength <= 64 * 1024, "payload_too_large", 413);
  return value as Record<string, unknown>;
}
export interface TriggerArgs {
  workspaceId: string; workflowId: string; triggerNodeKey: string;
  triggerType: "webhook" | "schedule" | "telegram" | "github" | "manual";
  payload: unknown; mode?: "live" | "test"; idempotencyKey: string; inline?: boolean;
  event?: { source: "telegram" | "github" | "custom"; eventId: string };
}
/** Caller may provide its transaction (schedule cursor update belongs to the same commit). */
export async function insertTrigger(tx: Database, args: TriggerArgs): Promise<{ executionId: string; queued: boolean }> {
  const key = `trigger:${args.workspaceId}:${args.workflowId}:${args.triggerNodeKey}:${args.idempotencyKey}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const [existingJob] = await tx.select({ executionId: jobs.executionId, workspaceId: jobs.workspaceId }).from(jobs)
    .where(and(eq(jobs.type, "run_execution"), eq(jobs.idempotencyKey, key))).limit(1);
  if (existingJob) {
    assert(existingJob.workspaceId === args.workspaceId && existingJob.executionId, "idempotency_conflict", 409);
    return { executionId: existingJob.executionId, queued: false };
  }
  const [workflow] = await tx.select().from(workflows).where(and(eq(workflows.id, args.workflowId), eq(workflows.workspaceId, args.workspaceId))).for("share").limit(1);
  assert(workflow);
  assert(workflow.status !== "archived" && (workflow.status === "active" || args.mode === "test"), "workflow_inactive", 409);
  const check = validateDefinition(workflow.definition);
  assert(check.ok, "invalid_definition", 422);
  const trigger = check.value.nodes.find((n) => n.key === args.triggerNodeKey);
  assert(trigger && trigger.type === `trigger.${args.triggerType}`, "invalid_trigger", 422);
  await validateWorkflowSafety(tx, args.workspaceId, check.value, args.mode !== "test", workflow.id);
  const payload = capPayload(args.payload);
  const [execution] = await tx.insert(executions).values({ workspaceId: args.workspaceId, workflowId: args.workflowId,
    workflowVersion: workflow.version, snapshot: check.value, triggerNode: args.triggerNodeKey, triggerType: args.triggerType,
    mode: args.mode ?? "live", payload, status: "queued" }).returning({ id: executions.id });
  assert(execution, "execution_creation_failed", 500);
  const job = await enqueueJob(tx, { type: "run_execution", executionId: execution.id, workspaceId: args.workspaceId, idempotencyKey: key });
  assert(!job.duplicate, "idempotency_conflict", 409);
  if (args.event) await tx.insert(webhookEvents).values({ workspaceId: args.workspaceId, source: args.event.source,
    eventId: `${args.workflowId}:${args.triggerNodeKey}:${args.event.eventId}`, signatureOk: true, payload, status: "processed", executionId: execution.id });
  return { executionId: execution.id, queued: true };
}
export async function createExecutionForTrigger(db: Db, _env: Env, args: TriggerArgs) {
  return db.transaction((tx) => insertTrigger(tx, args));
}
export async function findNodeByWebhookPath(db: Db, path: string) {
  // Ambiguous paths fail closed, even if the schema has no global unique constraint.
  const matches = await db.select({ node: nodes, workflow: workflows }).from(nodes)
    .innerJoin(workflows, eq(nodes.workflowId, workflows.id))
    .where(and(eq(nodes.webhookPath, path), eq(workflows.status, "active"))).limit(2);
  return matches.length === 1 ? matches[0] : null;
}
export function webhookEventId(source: string, payload: unknown): string {
  if (source === "telegram") return String((payload as { update_id: number }).update_id);
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}
