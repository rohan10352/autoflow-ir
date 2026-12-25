// Apply db/migrations/*.sql in order to DATABASE_URL (run from repo root).
// Usage: node -I scripts/migrate.mjs   (or pnpm db:migrate)
import { readFileSync, readdirSync } from "node:fs";
import postgres from "postgres";

const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL is required"); process.exit(1); }

const sql = postgres(url, { prepare: false });
await sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`;
const applied = new Set((await sql`select name from schema_migrations`).map((r) => r.name));

const files = readdirSync("db/migrations").filter((f) => f.endsWith(".sql")).sort();
for (const f of files) {
  if (applied.has(f)) { console.log("skip (applied)", f); continue; }
  await sql.unsafe(readFileSync(`db/migrations/${f}`, "utf8"));
  await sql`insert into schema_migrations (name) values (${f})`;
  console.log("applied", f);
}
await sql.end();
