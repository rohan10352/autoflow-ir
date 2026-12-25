import { AsyncLocalStorage } from "node:async_hooks";
import { handleAsNodeRequest } from "cloudflare:node";
import { createDb, rawSql } from "@autoflow/db";
import { buildApp, type AppDependencies } from "./app.js";
import { parseEnv } from "./env.js";
import { sweep } from "./jobs/sweeper.js";
const scope = new AsyncLocalStorage<AppDependencies>();
// Only the HTTP server is isolate-scoped. Postgres connections are event-scoped.
const ready = buildApp(() => {
  const deps = scope.getStore();
  if (!deps) throw new Error("API request context missing");
  return deps;
}).then((app) => { app.server.listen(8787); return app; });
export default {
  async fetch(request: Request, bindings: unknown, ctx: ExecutionContext): Promise<Response> {
    let env;
    try { env = parseEnv(bindings); } catch { return Response.json({ error: "configuration_error" }, { status: 503 }); }
    const db = createDb(env.DATABASE_URL);
    try {
      await ready;
      return await scope.run({ db, env }, () => handleAsNodeRequest(8787, request));
    } finally { ctx.waitUntil(rawSql(db).end({ timeout: 2 })); }
  },
  async scheduled(_event: ScheduledController, bindings: unknown, ctx: ExecutionContext): Promise<void> {
    const env = parseEnv(bindings);
    const db = createDb(env.DATABASE_URL);
    ctx.waitUntil((async () => { try { await sweep(db, env); } finally { await rawSql(db).end({ timeout: 2 }); } })());
  },
} satisfies ExportedHandler;
