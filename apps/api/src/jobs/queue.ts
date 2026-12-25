import type { Db } from "@autoflow/db";
import { sql } from "drizzle-orm";
import { rows } from "../util/validation.js";
export type Database = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];
export interface ClaimedJob {
  id: number; executionId: string | null; workspaceId: string | null; type: string;
  payload: Record<string, unknown>; attempts: number; maxAttempts: number; workerId: string;
}
export async function enqueueJob(db: Database, args: { type: string; payload?: Record<string, unknown>; executionId?: string | null;
  workspaceId?: string | null; priority?: number; runAt?: Date; idempotencyKey?: string | null; maxAttempts?: number;
}): Promise<{ id: number | null; duplicate: boolean }> {
  const result = await db.execute(sql`
    insert into jobs (type, payload, execution_id, workspace_id, priority, run_at, max_attempts, idempotency_key)
    values (${args.type}, ${JSON.stringify(args.payload ?? {})}::jsonb, ${args.executionId ?? null}::uuid,
      ${args.workspaceId ?? null}::uuid, ${args.priority ?? 100}, ${(args.runAt ?? new Date()).toISOString()}::timestamptz,
      ${args.maxAttempts ?? 3}, ${args.idempotencyKey ?? null})
    on conflict (type, idempotency_key) where idempotency_key is not null do nothing returning id`);
  const row = rows<{ id: number }>(result)[0];
  return { id: row ? Number(row.id) : null, duplicate: !row };
}
export async function claimJobs(db: Database, workerId: string, limit: number): Promise<ClaimedJob[]> {
  const result = await db.execute(sql`
    update jobs j set status = 'running', locked_by = ${workerId}, locked_at = now(), attempts = j.attempts + 1,
      started_at = coalesce(j.started_at, now()), updated_at = now()
    from (select id from jobs where status = 'queued' and run_at <= now() and attempts < max_attempts
      order by priority desc, run_at, id for update skip locked limit ${Math.min(Math.max(limit, 1), 10)}) ready
    where j.id = ready.id
    returning j.id, j.execution_id, j.workspace_id, j.type, j.payload, j.attempts, j.max_attempts`);
  return rows<Record<string, unknown>>(result).map((r) => ({ id: Number(r.id), executionId: r.execution_id as string | null,
    workspaceId: r.workspace_id as string | null, type: String(r.type), payload: r.payload as Record<string, unknown>,
    attempts: Number(r.attempts), maxAttempts: Number(r.max_attempts), workerId }));
}
export class LeaseLostError extends Error { constructor() { super("job_lease_lost"); } }
/** Refresh a lease only while it still belongs to this exact claim. Never resurrect an expired lease. */
export async function assertLease(db: Database, job: ClaimedJob): Promise<void> {
  const result = await db.execute(sql`update jobs set locked_at = now(), updated_at = now()
    where id = ${job.id} and status = 'running' and locked_by = ${job.workerId} and attempts = ${job.attempts}
      and locked_at + timeout_after > now() returning id`);
  if (!rows(result).length) throw new LeaseLostError();
}
export type JobOutcome = "completed" | "retry" | "fail";
export async function finishJob(db: Database, job: ClaimedJob, outcome: JobOutcome): Promise<boolean> {
  // Queue terminal transition and matching execution failure share one SQL statement.
  const result = await db.execute(sql`
    with finished as (
      update jobs set
        status = case when ${outcome} = 'completed' then 'completed' when ${outcome} = 'fail' or attempts >= max_attempts then 'failed' else 'queued' end,
        run_at = case when ${outcome} = 'retry' and attempts < max_attempts then now() + interval '1 second' * power(2, least(attempts, 8)) * (0.75 + random() * 0.5) else run_at end,
        last_error = case when ${outcome} = 'completed' then null else 'execution_attempt_failed' end,
        locked_by = null, locked_at = null,
        finished_at = case when ${outcome} != 'retry' or attempts >= max_attempts then now() else null end, updated_at = now()
      where id = ${job.id} and status = 'running' and locked_by = ${job.workerId} and attempts = ${job.attempts}
        and locked_at + timeout_after > now()
      returning id, status, execution_id
    ), failed_execution as (
      update executions e set status = 'error', error = '{"code":"job_failed"}'::jsonb, finished_at = now(), updated_at = now()
      from finished f where f.status = 'failed' and e.id = f.execution_id and e.status in ('queued', 'running') returning e.id
    ) select id from finished`);
  return rows(result).length > 0;
}
export async function recoverStuckJobs(db: Database): Promise<number> {
  const result = await db.execute(sql`
    with recovered as (
      update jobs set status = case when attempts >= max_attempts then 'failed' else 'queued' end,
        run_at = now() + interval '1 second' * power(2, least(attempts, 8)), locked_by = null, locked_at = null,
        last_error = 'lease_expired', finished_at = case when attempts >= max_attempts then now() else null end, updated_at = now()
      where (status = 'running' and locked_at + timeout_after <= now()) or (status = 'queued' and attempts >= max_attempts)
      returning id, execution_id, status
    ), failed_execution as (
      update executions e set status = 'error', error = '{"code":"job_recovery_exhausted"}'::jsonb, finished_at = now(), updated_at = now()
      from recovered r where r.status = 'failed' and e.id = r.execution_id and e.status in ('queued', 'running') returning e.id
    ) select id from recovered`);
  return rows(result).length;
}
