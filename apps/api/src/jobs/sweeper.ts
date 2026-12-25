import { randomUUID } from "node:crypto";
import { nodes, executions, type Db } from "@autoflow/db";
import { and, eq, lte, sql } from "drizzle-orm";
import { recoverStuckJobs, enqueueJob } from "./queue.js";
import { processJobs } from "./runner.js";
import { insertTrigger } from "../services/trigger.js";
import { nextSchedule } from "../services/workflow-safety.js";
import { rows } from "../util/validation.js";
import type { Env } from "../env.js";
/** A bounded sweep; DB durability, not in-memory timers, provides recovery. */
export async function sweep(db: Db, env: Env, now = new Date()) {
  const recovered = await recoverStuckJobs(db);
  let scheduled = 0;
  // SKIP LOCKED and cursor updates run in the same transaction as execution/job insertion.
  for (let i = 0; i < 20; i++) {
    const ran = await db.transaction(async (tx) => {
      const result = await tx.execute(sql`select n.id, n.workflow_id, n.key, n.cron, n.cron_timezone, n.cron_next_run_at, w.workspace_id
        from nodes n join workflows w on w.id = n.workflow_id
        where n.type = 'trigger.schedule' and w.status = 'active' and n.cron_next_run_at <= ${now.toISOString()}::timestamptz
        order by n.cron_next_run_at for update of n skip locked limit 1`);
      const row = rows<Record<string, unknown>>(result)[0];
      if (!row) return false;
      const due = new Date(String(row.cron_next_run_at));
      const next = nextSchedule(String(row.cron), String(row.cron_timezone ?? "Asia/Tehran"), now);
      await insertTrigger(tx, { workspaceId: String(row.workspace_id), workflowId: String(row.workflow_id), triggerNodeKey: String(row.key),
        triggerType: "schedule", payload: { scheduledFor: due.toISOString() }, idempotencyKey: due.toISOString() });
      await tx.update(nodes).set({ cronLastRunFor: due, cronNextRunAt: next, updatedAt: now }).where(eq(nodes.id, String(row.id)));
      return true;
    });
    if (!ran) break;
    scheduled++;
  }
  // Repair a waiting execution if a worker died after persistence but before inserting its delayed job.
  await db.transaction(async (tx) => {
    const waiting = await tx.select().from(executions).where(and(eq(executions.status, "waiting"), lte(executions.nextRunAt, now))).for("update", { skipLocked: true }).limit(20);
    for (const execution of waiting) if (execution.nextRunAt) await enqueueJob(tx, { type: "run_execution", executionId: execution.id,
      workspaceId: execution.workspaceId, runAt: execution.nextRunAt, idempotencyKey: `delay:${execution.id}:${execution.nextRunAt.toISOString()}` });
  });
  const processed = await processJobs(db, env, `sweep-${randomUUID()}`, 3);
  // Keep trigger idempotency keys/jobs: pruning them would permit an old delivery to run again.
  await db.execute(sql`delete from rate_limits where key in (select key from rate_limits where expires_at < now() - interval '1 day' limit 500)`);
  await db.execute(sql`delete from sessions where id in (select id from sessions where expires_at < now() - interval '1 day' limit 500)`);
  return { recovered, scheduled, processed };
}
