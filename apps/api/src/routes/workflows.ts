import type { FastifyInstance } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { getActivationIssues, importWorkflow, slugify, type WorkflowDefinition } from "@autoflow/core";
import { executions, executionSteps, nodes, workflows } from "@autoflow/db";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { createExecutionForTrigger } from "../services/trigger.js";
import { githubRequest, putFile, getFile } from "../services/github.js";
import { parseDefinition, validateWorkflowSafety, scopedCredential, nextSchedule } from "../services/workflow-safety.js";
import { idParams, name, uuid, assert, ApiError } from "../util/validation.js";
import type { Database } from "../jobs/queue.js";
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
export const canonicalHash = (def: WorkflowDefinition) => createHash("sha256").update(stable(def)).digest("hex");
async function syncProjection(db: Database, workflowId: string, def: WorkflowDefinition) {
  await db.delete(nodes).where(eq(nodes.workflowId, workflowId));
  for (const n of def.nodes) await db.insert(nodes).values({ workflowId, key: n.key, type: n.type, name: n.name,
    positionX: n.position.x, positionY: n.position.y, config: n.config,
    credentialId: n.config.credentialId ? String(n.config.credentialId) : null,
    webhookPath: ["trigger.webhook", "trigger.telegram"].includes(n.type) ? String(n.config.path) : null,
    cron: n.type === "trigger.schedule" ? String(n.config.cron) : null,
    cronTimezone: n.type === "trigger.schedule" ? String(n.config.timezone ?? "Asia/Tehran") : null,
    cronNextRunAt: n.type === "trigger.schedule" ? nextSchedule(String(n.config.cron), String(n.config.timezone ?? "Asia/Tehran")) : null });
}
async function lockWorkflow(db: Database, id: string, ws: string) {
  const [wf] = await db.select().from(workflows).where(and(eq(workflows.id, id), eq(workflows.workspaceId, ws))).for("update").limit(1);
  assert(wf); return wf;
}
export async function workflowRoutes(app: FastifyInstance): Promise<void> {
  const read = { preHandler: [app.requireAuth] };
  // Workflows can use tenant credentials and transmit tenant data: owner/admin only.
  const write = { preHandler: [app.requireAuth, app.requireAdmin] };
  app.get("/workflows", read, async (req) => ({ workflows: await app.db.select({ id: workflows.id, name: workflows.name, slug: workflows.slug,
    status: workflows.status, version: workflows.version, syncState: workflows.syncState, updatedAt: workflows.updatedAt })
    .from(workflows).where(eq(workflows.workspaceId, req.auth!.workspaceId)).orderBy(desc(workflows.updatedAt)).limit(200) }));
  app.post("/workflows", write, async (req, reply) => {
    const b = z.object({ name, definition: z.unknown() }).strict().parse(req.body);
    const def = parseDefinition(b.definition);
    const row = await app.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(1129070676, 2)`);
      await validateWorkflowSafety(tx, req.auth!.workspaceId, def, false);
      const [wf] = await tx.insert(workflows).values({ workspaceId: req.auth!.workspaceId, name: b.name, slug: `${slugify(b.name)}-${randomUUID().slice(0, 8)}`,
        definition: def, definitionHash: canonicalHash(def), createdBy: req.auth!.userId }).returning();
      assert(wf); await syncProjection(tx, wf.id, def); return wf;
    });
    return reply.code(201).send({ workflow: row });
  });
  app.post("/workflows/import", write, async (req, reply) => {
    const b = z.object({ json: z.unknown(), format: z.enum(["n8n", "make", "zapier", "auto"]).default("auto"), save: z.boolean().default(true), name: name.optional() }).strict().parse(req.body);
    let result;
    try { result = importWorkflow(b.json, b.format); } catch { throw new ApiError(422, "import_failed"); }
    const def = parseDefinition(result.definition);
    // Imported definitions carry importMetadata.safety; unsafe imports stay drafts until remapped.
    if (!b.save) return { warnings: result.warnings, unsupported: result.unsupported, safety: result.safety, format: result.format, workflowId: null };
    const row = await app.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(1129070676, 2)`);
      await validateWorkflowSafety(tx, req.auth!.workspaceId, def, false);
      const [wf] = await tx.insert(workflows).values({ workspaceId: req.auth!.workspaceId, name: b.name ?? def.name, slug: `${slugify(b.name ?? def.name)}-${randomUUID().slice(0, 8)}`,
        definition: def, definitionHash: canonicalHash(def), origin: { format: result.format, warnings: result.warnings, unsupported: result.unsupported }, createdBy: req.auth!.userId }).returning();
      assert(wf); await syncProjection(tx, wf.id, def); return wf;
    });
    return reply.code(201).send({ ...result, workflowId: row.id });
  });
  app.get("/workflows/:id", write, async (req) => {
    const { id } = idParams.parse(req.params);
    const [wf] = await app.db.select().from(workflows).where(and(eq(workflows.id, id), eq(workflows.workspaceId, req.auth!.workspaceId))).limit(1);
    assert(wf); return { workflow: wf };
  });
  app.put("/workflows/:id", write, async (req) => {
    const { id } = idParams.parse(req.params);
    const b = z.object({ name: name.optional(), definition: z.unknown().optional(), expectedVersion: z.number().int().positive() }).strict().parse(req.body);
    const row = await app.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(1129070676, 2)`);
      const wf = await lockWorkflow(tx, id, req.auth!.workspaceId);
      assert(b.expectedVersion === wf.version, "version_conflict", 409);
      const def = b.definition === undefined ? parseDefinition(wf.definition) : parseDefinition(b.definition);
      await validateWorkflowSafety(tx, req.auth!.workspaceId, def, wf.status === "active", id);
      const [updated] = await tx.update(workflows).set({ name: b.name ?? wf.name, definition: def, definitionHash: canonicalHash(def), version: wf.version + 1,
        syncState: wf.githubSyncEnabled ? "pending_push" : "off", updatedAt: new Date() }).where(and(eq(workflows.id, id), eq(workflows.workspaceId, req.auth!.workspaceId))).returning();
      await syncProjection(tx, id, def); return updated;
    });
    return { workflow: row };
  });
  app.post("/workflows/:id/activate", write, async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const b = z.object({ enable: z.boolean().default(true) }).strict().parse(req.body ?? {});
    const result = await app.db.transaction(async (tx): Promise<{ updated: { id: string; status: string } } | { blocked: string[] }> => {
      const wf = await lockWorkflow(tx, id, req.auth!.workspaceId);
      assert(wf.status !== "archived", "workflow_archived", 409);
      if (b.enable) {
        const def = parseDefinition(wf.definition);
        // Core is the activation authority: unsupported imports/nodes/expressions block activation.
        const issues = getActivationIssues(def);
        if (issues.length > 0) return { blocked: issues };
        await validateWorkflowSafety(tx, req.auth!.workspaceId, def, true, id);
      }
      const [updated] = await tx.update(workflows).set({ status: b.enable ? "active" : "paused", updatedAt: new Date() })
        .where(and(eq(workflows.id, id), eq(workflows.workspaceId, req.auth!.workspaceId))).returning({ id: workflows.id, status: workflows.status });
      return { updated: updated! };
    });
    if ("blocked" in result) return reply.code(422).send({ error: "activation_blocked", issues: result.blocked });
    return { workflow: result.updated };
  });
  app.delete("/workflows/:id", write, async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const [wf] = await app.db.update(workflows).set({ status: "archived", updatedAt: new Date() })
      .where(and(eq(workflows.id, id), eq(workflows.workspaceId, req.auth!.workspaceId))).returning({ id: workflows.id });
    assert(wf); return reply.code(204).send();
  });
  app.post("/workflows/:id/run", write, async (req, reply) => {
    const { id } = idParams.parse(req.params);
    const b = z.object({ payload: z.record(z.unknown()).default({}), mode: z.enum(["test", "live"]).default("test"), triggerNodeKey: z.string().optional() }).strict().parse(req.body ?? {});
    const key = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).parse(req.headers["idempotency-key"]);
    const [wf] = await app.db.select().from(workflows).where(and(eq(workflows.id, id), eq(workflows.workspaceId, req.auth!.workspaceId))).limit(1);
    assert(wf); const trigger = parseDefinition(wf.definition).nodes.find((n) => n.type === "trigger.manual" && (!b.triggerNodeKey || n.key === b.triggerNodeKey));
    assert(trigger, "manual_trigger_required", 422);
    return reply.code(202).send(await createExecutionForTrigger(app.db, app.env, { workspaceId: req.auth!.workspaceId, workflowId: id, triggerNodeKey: trigger.key,
      triggerType: "manual", payload: b.payload, mode: b.mode, idempotencyKey: key }));
  });
  app.get("/workflows/:id/executions", write, async (req) => {
    const { id } = idParams.parse(req.params);
    return { executions: await app.db.select().from(executions).where(and(eq(executions.workflowId, id), eq(executions.workspaceId, req.auth!.workspaceId))).orderBy(desc(executions.createdAt)).limit(50) };
  });
  app.get("/executions/:id", write, async (req) => {
    const { id } = idParams.parse(req.params);
    const [execution] = await app.db.select().from(executions).where(and(eq(executions.id, id), eq(executions.workspaceId, req.auth!.workspaceId))).limit(1);
    assert(execution); const steps = await app.db.select().from(executionSteps).where(eq(executionSteps.executionId, id)).orderBy(executionSteps.seq);
    return { execution, steps };
  });
  app.post("/workflows/:id/sync/connect", write, async (req) => {
    const { id } = idParams.parse(req.params);
    const b = z.object({ repo: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/), branch: z.string().regex(/^[A-Za-z0-9_./-]{1,120}$/).refine((v) => !v.includes("..") && !v.startsWith("/")).default("main"), credentialId: uuid }).strict().parse(req.body);
    const row = await app.db.transaction(async (tx) => {
      await lockWorkflow(tx, id, req.auth!.workspaceId);
      const cred = await scopedCredential(tx, req.auth!.workspaceId, b.credentialId, "github_pat");
      // Verify the selected account has repository access before connecting it.
      const secret = await app.decrypt(cred.sealed);
      assert(typeof secret.pat === "string", "invalid_credential", 422);
      const repo = await githubRequest(secret.pat, `/repos/${b.repo}`);
      assert(repo.status === 200 && (repo.json as { permissions?: { push?: boolean } }).permissions?.push === true, "github_repo_forbidden", 403);
      const [updated] = await tx.update(workflows).set({ githubSyncEnabled: true, githubRepo: b.repo, githubBranch: b.branch, githubCredentialId: b.credentialId,
        githubPath: `autoflow/${id}.json`, githubCommitSha: null, syncState: "pending_push", updatedAt: new Date() })
        .where(and(eq(workflows.id, id), eq(workflows.workspaceId, req.auth!.workspaceId))).returning(); return updated;
    }); return { workflow: row };
  });
  app.post("/workflows/:id/sync/push", write, async (req) => {
    const { id } = idParams.parse(req.params);
    return app.db.transaction(async (tx) => {
      const wf = await lockWorkflow(tx, id, req.auth!.workspaceId);
      assert(wf.githubSyncEnabled && wf.githubCredentialId && wf.githubRepo && wf.githubBranch && wf.githubPath, "not_connected", 409);
      assert(wf.syncState !== "conflict", "sync_conflict", 409);
      const credential = await scopedCredential(tx, req.auth!.workspaceId, wf.githubCredentialId, "github_pat");
      const token = (await app.decrypt(credential.sealed)).pat;
      assert(typeof token === "string", "invalid_credential", 422);
      const remote = await getFile(githubRequest, { token, repo: wf.githubRepo, branch: wf.githubBranch, path: wf.githubPath });
      if ((remote?.sha ?? null) !== wf.githubCommitSha) {
        await tx.update(workflows).set({ syncState: "conflict" }).where(eq(workflows.id, id));
        return { status: "conflict" };
      }
      const result = await putFile(githubRequest, { token, repo: wf.githubRepo, branch: wf.githubBranch, path: wf.githubPath,
        content: Buffer.from(JSON.stringify(wf.definition, null, 2)).toString("base64"), message: `autoflow: sync ${wf.id} v${wf.version}`, expectedSha: wf.githubCommitSha });
      await tx.update(workflows).set({ syncState: "synced", githubCommitSha: result.sha, lastSyncedAt: new Date(), updatedAt: new Date() }).where(eq(workflows.id, id));
      return { status: "synced" };
    });
  });
  app.post("/workflows/:id/sync/pull", write, async (req) => {
    const { id } = idParams.parse(req.params);
    return app.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(1129070676, 2)`);
      const wf = await lockWorkflow(tx, id, req.auth!.workspaceId);
      assert(wf.githubSyncEnabled && wf.githubCredentialId && wf.githubRepo && wf.githubBranch && wf.githubPath, "not_connected", 409);
      const cred = await scopedCredential(tx, req.auth!.workspaceId, wf.githubCredentialId, "github_pat");
      const token = (await app.decrypt(cred.sealed)).pat; assert(typeof token === "string", "invalid_credential", 422);
      const remote = await getFile(githubRequest, { token, repo: wf.githubRepo, branch: wf.githubBranch, path: wf.githubPath });
      assert(remote, "remote_missing", 404);
      let parsed: unknown;
      try { parsed = JSON.parse(Buffer.from(remote.content, "base64").toString("utf8")); } catch { throw new ApiError(422, "invalid_remote_definition"); }
      const def = parseDefinition(parsed); const hash = canonicalHash(def);
      if (hash === canonicalHash(parseDefinition(wf.definition))) {
        await tx.update(workflows).set({ syncState: "synced", githubCommitSha: remote.sha, lastSyncedAt: new Date() }).where(eq(workflows.id, id));
        return { status: "in_sync" };
      }
      if (["pending_push", "conflict"].includes(wf.syncState)) {
        // Preserve definition, projection, version, and last-known SHA. No remote data is written locally.
        await tx.update(workflows).set({ syncState: "conflict", updatedAt: new Date() }).where(eq(workflows.id, id));
        return { status: "conflict" };
      }
      await validateWorkflowSafety(tx, req.auth!.workspaceId, def, false, id);
      await tx.update(workflows).set({ definition: def, definitionHash: hash, version: wf.version + 1, status: "paused",
        syncState: "synced", githubCommitSha: remote.sha, lastSyncedAt: new Date(), updatedAt: new Date() }).where(eq(workflows.id, id));
      await syncProjection(tx, id, def);
      return { status: "pulled", requiresActivation: true };
    });
  });
}
