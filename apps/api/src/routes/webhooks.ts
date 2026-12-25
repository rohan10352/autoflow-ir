import type { FastifyInstance } from "fastify";
import { credentials, workflows } from "@autoflow/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { createHmac } from "node:crypto";
import { createExecutionForTrigger, findNodeByWebhookPath, webhookEventId } from "../services/trigger.js";
import { safeEqual } from "../util/secrets.js";
import { ApiError, assert } from "../util/validation.js";
import { parseDefinition } from "../services/workflow-safety.js";
const pathParams = z.object({ path: z.string().regex(/^[A-Za-z0-9_-]{12,120}$/) }).strict();
export async function webhookRoutes(app: FastifyInstance): Promise<void> {
  app.post("/hooks/telegram/:path", async (req, reply) => {
    const { path } = pathParams.parse(req.params);
    const found = await findNodeByWebhookPath(app.db, path);
    assert(found && found.node.type === "trigger.telegram");
    const [credential] = found.node.credentialId ? await app.db.select().from(credentials)
      .where(and(eq(credentials.id, found.node.credentialId), eq(credentials.workspaceId, found.workflow.workspaceId), eq(credentials.type, "telegram_bot"))).limit(1) : [];
    assert(credential, "bad_signature", 401);
    const secret = (await app.decrypt(credential.sealed)).webhookSecret;
    const header = req.headers["x-telegram-bot-api-secret-token"];
    assert(typeof secret === "string" && typeof header === "string" && safeEqual(header, secret), "bad_signature", 401);
    const payload = z.object({ update_id: z.number().int().nonnegative().safe() }).passthrough().parse(req.body);
    const eventId = webhookEventId("telegram", payload);
    const result = await createExecutionForTrigger(app.db, app.env, { workspaceId: found.workflow.workspaceId, workflowId: found.workflow.id,
      triggerNodeKey: found.node.key, triggerType: "telegram", payload, idempotencyKey: eventId, event: { source: "telegram", eventId } });
    return reply.send({ ok: true, ...result, duplicate: !result.queued });
  });
  app.post("/hooks/github", async (req) => {
    const signature = req.headers["x-hub-signature-256"];
    assert(typeof signature === "string" && /^sha256=[0-9a-f]{64}$/.test(signature) && req.rawBody, "bad_signature", 401);
    // HMAC covers exact received bytes including whitespace and key order.
    const expected = `sha256=${createHmac("sha256", app.env.GITHUB_WEBHOOK_SECRET).update(req.rawBody).digest("hex")}`;
    assert(safeEqual(signature, expected), "bad_signature", 401);
    const event = z.enum(["push", "ping"]).safeParse(req.headers["x-github-event"]);
    if (!event.success || event.data !== "push") return { ok: true, ignored: true };
    const delivery = z.string().uuid().parse(req.headers["x-github-delivery"]);
    const payload = z.object({ repository: z.object({ full_name: z.string().regex(/^[\w.-]+\/[\w.-]+$/) }).passthrough(), ref: z.string().min(1) }).passthrough().parse(req.body);
    const synced = await app.db.select().from(workflows).where(and(eq(workflows.status, "active"), eq(workflows.githubSyncEnabled, true), eq(workflows.githubRepo, payload.repository.full_name)));
    const results = [];
    for (const wf of synced) {
      if (!wf.githubBranch || payload.ref !== `refs/heads/${wf.githubBranch}` || !wf.githubCredentialId) continue;
      // Connected credential must still belong to the target tenant.
      const [cred] = await app.db.select({ id: credentials.id }).from(credentials).where(and(eq(credentials.id, wf.githubCredentialId), eq(credentials.workspaceId, wf.workspaceId), eq(credentials.type, "github_pat"))).limit(1);
      if (!cred) continue;
      for (const trigger of parseDefinition(wf.definition).nodes.filter((n) => n.type === "trigger.github")) {
        const result = await createExecutionForTrigger(app.db, app.env, { workspaceId: wf.workspaceId, workflowId: wf.id,
          triggerNodeKey: trigger.key, triggerType: "github", payload, idempotencyKey: delivery, event: { source: "github", eventId: delivery } });
        results.push({ workflowId: wf.id, ...result });
      }
    }
    return { ok: true, workflows: results };
  });
  app.post("/hooks/custom/:path", async (req) => {
    const { path } = pathParams.parse(req.params);
    const found = await findNodeByWebhookPath(app.db, path);
    assert(found && found.node.type === "trigger.webhook");
    const secret = (found.node.config as Record<string, unknown>).secret;
    const supplied = req.headers["x-autoflow-secret"];
    assert(typeof secret === "string" && secret.length >= 32 && typeof supplied === "string" && safeEqual(secret, supplied), "bad_signature", 401);
    const payload = z.record(z.unknown()).parse(req.body);
    const eventId = z.string().regex(/^[A-Za-z0-9_-]{8,128}$/).parse(req.headers["idempotency-key"]);
    const result = await createExecutionForTrigger(app.db, app.env, { workspaceId: found.workflow.workspaceId, workflowId: found.workflow.id,
      triggerNodeKey: found.node.key, triggerType: "webhook", payload, idempotencyKey: eventId, event: { source: "custom", eventId } });
    return { ok: true, ...result, duplicate: !result.queued };
  });
}
