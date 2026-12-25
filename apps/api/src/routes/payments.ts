import type { FastifyInstance } from "fastify";
import { cryptoWallets, paymentGateways, paymentLogs } from "@autoflow/db";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { name, uuid, ApiError } from "../util/validation.js";
import { scopedCredential } from "../services/workflow-safety.js";
export async function paymentRoutes(app: FastifyInstance): Promise<void> {
  const read = { preHandler: [app.requireAuth] };
  const admin = { preHandler: [app.requireAuth, app.requireAdmin] };
  app.get("/payments/gateways", read, async (req) => ({ gateways: await app.db.select({ id: paymentGateways.id, provider: paymentGateways.provider,
    name: paymentGateways.name, mode: paymentGateways.mode, isEnabled: paymentGateways.isEnabled }).from(paymentGateways)
    .where(eq(paymentGateways.workspaceId, req.auth!.workspaceId)).orderBy(desc(paymentGateways.createdAt)).limit(100) }));
  app.post("/payments/gateways", admin, async (req, reply) => {
    const b = z.object({ provider: z.enum(["zarinpal", "idpay", "nowpayments"]), name, mode: z.literal("sandbox").default("sandbox"), credentialId: uuid.optional() }).strict().parse(req.body);
    if (b.credentialId) await scopedCredential(app.db, req.auth!.workspaceId, b.credentialId);
    const [gateway] = await app.db.insert(paymentGateways).values({ ...b, workspaceId: req.auth!.workspaceId, config: {}, isEnabled: false }).returning();
    return reply.code(201).send({ gateway, integrationAvailable: false });
  });
  app.get("/payments/logs", read, async (req) => ({ logs: await app.db.select().from(paymentLogs).where(eq(paymentLogs.workspaceId, req.auth!.workspaceId)).orderBy(desc(paymentLogs.createdAt)).limit(100) }));
  app.post("/payments/link", admin, async () => {
    // Never return a fictitious checkout URL or create a misleading successful payment record.
    throw new ApiError(501, "payment_integration_unavailable");
  });
  app.post("/payments/webhook/:provider", async () => { throw new ApiError(501, "payment_integration_unavailable"); });
  app.get("/payments/wallets", read, async (req) => ({ wallets: await app.db.select().from(cryptoWallets).where(eq(cryptoWallets.workspaceId, req.auth!.workspaceId)).orderBy(desc(cryptoWallets.createdAt)).limit(100) }));
  app.post("/payments/wallets", admin, async (req, reply) => {
    const b = z.object({ chain: z.enum(["bitcoin", "ethereum", "tron", "polygon"]), address: z.string().regex(/^[A-Za-z0-9]{20,120}$/), label: name.optional() }).strict().parse(req.body);
    const [wallet] = await app.db.insert(cryptoWallets).values({ ...b, workspaceId: req.auth!.workspaceId }).returning();
    return reply.code(201).send({ wallet, monitoringAvailable: false });
  });
}
