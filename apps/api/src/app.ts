import Fastify from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import type { Db } from "@autoflow/db";
import { ZodError } from "zod";
import { parseEnv, type Env } from "./env.js";
import { requireAuth, requireRoles } from "./util/auth.js";
import { sealSecret, unsealSecret } from "./util/secrets.js";
import { ApiError } from "./util/validation.js";
import { authRoutes } from "./routes/auth.js";
import { credentialRoutes } from "./routes/credentials.js";
import { crmRoutes } from "./routes/crm.js";
import { paymentRoutes } from "./routes/payments.js";
import { webhookRoutes } from "./routes/webhooks.js";
import { workflowRoutes } from "./routes/workflows.js";
export interface AppDependencies { db: Db; env: Env }
/** No network or database is opened here; inject dependencies for tests and Workers. */
export async function buildApp(deps: AppDependencies | (() => AppDependencies)) {
  const resolve = typeof deps === "function" ? deps : () => deps;
  if (typeof deps !== "function") parseEnv(deps.env);
  const app = Fastify({ logger: false, trustProxy: false, bodyLimit: 256 * 1024, requestTimeout: 25_000,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } });
  app.decorate("db", { getter: () => resolve().db });
  app.decorate("env", { getter: () => resolve().env });
  app.decorateRequest("auth", undefined);
  app.decorateRequest("rawBody", undefined);
  app.decorate("requireAuth", requireAuth(app));
  app.decorate("requireWrite", requireRoles("owner", "admin", "editor"));
  app.decorate("requireAdmin", requireRoles("owner", "admin"));
  app.decorate("seal", (value: Record<string, unknown>) => sealSecret(app.env.ENCRYPTION_KEY, value));
  app.decorate("decrypt", (sealed: string) => unsealSecret(app.env.ENCRYPTION_KEY, sealed));
  await app.register(cookie);
  await app.register(cors, { origin: (origin, cb) => cb(null, origin === app.env.WEB_ORIGIN), credentials: true, methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"], allowedHeaders: ["Authorization", "Content-Type", "Idempotency-Key", "X-Setup-Token"] });
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (req, body, done) => {
    const raw = body as Buffer;
    if (req.url.split("?")[0] === "/hooks/github") req.rawBody = raw;
    try { done(null, JSON.parse(raw.toString("utf8"))); } catch { done(new ApiError(400, "invalid_json"), undefined); }
  });
  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-content-type-options", "nosniff").header("cache-control", "no-store").header("referrer-policy", "no-referrer");
  });
  app.setErrorHandler((error: unknown, _req, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: "invalid_request" });
    const err = error as { statusCode?: number; code?: string; validation?: boolean };
    if (err.validation) return reply.code(400).send({ error: "invalid_request" });
    if (err instanceof ApiError) return reply.code(err.statusCode).send({ error: err.code });
    if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) return reply.code(err.statusCode).send({ error: "invalid_request" });
    return reply.code(500).send({ error: "internal_error" });
  });
  app.get("/health", async () => ({ ok: true }));
  await app.register(authRoutes);
  await app.register(credentialRoutes);
  await app.register(crmRoutes);
  await app.register(paymentRoutes);
  await app.register(webhookRoutes);
  await app.register(workflowRoutes);
  await app.ready();
  return app;
}
