import { runExecution, type ExecutorDeps } from "@autoflow/engine";
import { executions, type Db } from "@autoflow/db";
import { and, eq, inArray } from "drizzle-orm";
import { claimJobs, finishJob, enqueueJob, assertLease, LeaseLostError, type ClaimedJob } from "./queue.js";
import { exprEnv, type Env } from "../env.js";
import { unsealSecret } from "../util/secrets.js";
import { assert } from "../util/validation.js";
export function makeExecutorDeps(db: Db, env: Env, job: ClaimedJob) {
  return {
    db, env: exprEnv(env), decrypt: (sealed: string) => unsealSecret(env.ENCRYPTION_KEY, sealed),
    enqueueDelayed: async (executionId: string, runAt: Date): Promise<void> => {
      // Side effect guarded by the lease; engine additionally calls lease.assertOwned at checkpoints.
      await db.transaction(async (tx) => {
        await assertLease(tx, job);
        const [execution] = await tx.select().from(executions).where(and(eq(executions.id, executionId), eq(executions.workspaceId, job.workspaceId!))).limit(1);
        assert(execution, "execution_scope_mismatch", 409);
        await enqueueJob(tx, { type: "run_execution", executionId, workspaceId: execution.workspaceId, runAt,
          idempotencyKey: `delay:${executionId}:${runAt.toISOString()}` });
      });
    },
    assertOwned: (executionId: string): Promise<void> => assertLease(db, job),
    idempotencyKey: (executionId: string, nodeKey: string): string => `${executionId}:${nodeKey}`,
    lease: { jobId: job.id, workerId: job.workerId, attempt: job.attempts, assertOwned: () => assertLease(db, job) },
  } satisfies ExecutorDeps & { lease: { jobId: number; workerId: string; attempt: number; assertOwned(): Promise<void> } };
}
export async function processJobs(db: Db, env: Env, workerId: string, limit = 3): Promise<number> {
  let processed = 0;
  // Claim one at a time: later jobs must not expire while an earlier job runs.
  for (let i = 0; i < Math.min(limit, 10); i++) {
    const [job] = await claimJobs(db, workerId, 1);
    if (!job) break;
    if (job.type !== "run_execution" || !job.executionId || !job.workspaceId) { await finishJob(db, job, "fail"); continue; }
    try {
      await assertLease(db, job);
      const [execution] = await db.select({ workspaceId: executions.workspaceId }).from(executions).where(eq(executions.id, job.executionId)).limit(1);
      assert(execution?.workspaceId === job.workspaceId, "execution_scope_mismatch", 409);
      await runExecution(makeExecutorDeps(db, env, job), job.executionId);
      const [final] = await db.select({ status: executions.status }).from(executions).where(eq(executions.id, job.executionId)).limit(1);
      // The runner owns final execution transitions. 'waiting' defers via its own delayed job.
      if (final && !["success", "error", "canceled", "waiting"].includes(final.status)) {
        await db.update(executions).set({ status: "success", finishedAt: new Date(), updatedAt: new Date() })
          .where(and(eq(executions.id, job.executionId), eq(executions.workspaceId, job.workspaceId), inArray(executions.status, ["queued", "running"])));
      }
      await finishJob(db, job, "completed");
    } catch (error) {
      // A stale claimant must never acknowledge, retry, or mutate another claimant's work.
      // Engine records the failed step but leaves the execution non-terminal and throws.
      if (!(error instanceof LeaseLostError)) {
        const [execution] = await db.select({ status: executions.status }).from(executions)
          .where(and(eq(executions.id, job.executionId), eq(executions.workspaceId, job.workspaceId))).limit(1);
        const terminal = execution && ["success", "error", "canceled"].includes(execution.status);
        await finishJob(db, job, terminal ? "completed" : "retry");
      }
    }
    processed++;
  }
  return processed;
}
