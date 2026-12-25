import type { FastifyInstance } from "fastify";
import { credentials, nodes, workflows, paymentGateways, cryptoWallets } from "@autoflow/db";
import { randomToken } from "../util/secrets.js";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { idParams, name, assert } from "../util/validation.js";
const credentialBody = z.discriminatedUnion("type", [
  z.object({ name, type: z.literal("telegram_bot"), secret: z.object({ token: z.string().regex(/^\d{5,20}:[A-Za-z0-9_-]{20,200}$/) }).strict() }).strict(),
  z.object({ name, type: z.literal("github_pat"), secret: z.object({ pat: z.string().min(10).max(512) }).strict() }).strict(),
  z.object({ name, type: z.literal("http_secret"), secret: z.object({ token: z.string().min(1).max(4096) }).strict() }).strict(),
]);
export async function credentialRoutes(app: FastifyInstance): Promise<void> {
  const admin = { preHandler: [app.requireAuth, app.requireAdmin] };
  app.get("/credentials", admin, async (req) => ({ credentials: await app.db.select({ id: credentials.id, name: credentials.name, type: credentials.type, createdAt: credentials.createdAt })
    .from(credentials).where(eq(credentials.workspaceId, req.auth!.workspaceId)).orderBy(desc(credentials.createdAt)) }));
  app.post("/credentials", admin, async (req, reply) => {
    const b = credentialBody.parse(req.body);
    const webhookSecret = b.type === "telegram_bot" ? randomToken(32).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "") : undefined;
    const sealed = await app.seal({ ...b.secret, ...(webhookSecret ? { webhookSecret } : {}) });
    const [row] = await app.db.insert(credentials).values({ workspaceId: req.auth!.workspaceId, name: b.name, type: b.type, sealed,
      metadata: {}, createdBy: req.auth!.userId }).returning({ id: credentials.id, name: credentials.name, type: credentials.type });
    return reply.code(201).send({ credential: row });
  });
  app.delete("/credentials/:id", admin, async (req, reply) => {
    const { id } = idParams.parse(req.params);
    await app.db.transaction(async (tx) => {
      const [credential] = await tx.select().from(credentials).where(and(eq(credentials.id, id), eq(credentials.workspaceId, req.auth!.workspaceId))).for("update").limit(1);
      assert(credential);
      const [node] = await tx.select({ id: nodes.id }).from(nodes).where(eq(nodes.credentialId, id)).limit(1);
      const [gateway] = await tx.select({ id: paymentGateways.id }).from(paymentGateways).where(eq(paymentGateways.credentialId, id)).limit(1);
      const [wallet] = await tx.select({ id: cryptoWallets.id }).from(cryptoWallets).where(eq(cryptoWallets.credentialId, id)).limit(1);
      const [sync] = await tx.select({ id: workflows.id }).from(workflows).where(eq(workflows.githubCredentialId, id)).limit(1);
      assert(!node && !gateway && !wallet && !sync, "credential_in_use", 409);
      await tx.delete(credentials).where(and(eq(credentials.id, id), eq(credentials.workspaceId, req.auth!.workspaceId)));
    });
    return reply.code(204).send();
  });
}
