import { createDb, rawSql } from "@autoflow/db";
import { buildApp } from "./app.js";
import { parseEnv } from "./env.js";
import { sweep } from "./jobs/sweeper.js";
const env = parseEnv(process.env);
const db = createDb(env.DATABASE_URL);
const app = await buildApp({ db, env });
const port = Number(process.env.PORT ?? "8787");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
// Local entry deliberately binds loopback and never auto-loads an .env file.
await app.listen({ host: "127.0.0.1", port });
let active: Promise<unknown> | undefined;
const timer = setInterval(() => {
  if (active) return;
  active = sweep(db, env).catch(() => { process.stderr.write("API sweep failed\n"); }).finally(() => { active = undefined; });
}, 60_000);
timer.unref();
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true; clearInterval(timer);
  await app.close();
  await active;
  await rawSql(db).end({ timeout: 5 });
}
process.once("SIGINT", () => { void stop(); });
process.once("SIGTERM", () => { void stop(); });
