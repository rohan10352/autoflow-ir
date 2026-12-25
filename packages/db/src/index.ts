// Client factory. postgres.js per the official Drizzle+Supabase guide.
// prepare:false is required on Supabase transaction-mode poolers and harmless on
// session poolers / plain Postgres. max:5 respects Workers connection limits.
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import * as schema from "./schema.js";

export type Db = ReturnType<typeof createDb>;

export function createDb(url: string) {
  const client = postgres(url, {
    prepare: false,
    max: 5,
    idle_timeout: 20,
    connect_timeout: 10,
    fetch_types: false, // avoids an extra round-trip per new type discovery
    onnotice: () => {},
  });
  return drizzle(client, { schema });
}

export function rawSql(db: Db) {
  // Unmanaged client for queue primitives that need explicit transactions.
  return (db as unknown as { $client: postgres.Sql }).$client;
}

export * from "./schema.js";
