import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import type { JobData, JobHandler } from "@/jobs/registry";
import type { JobOpts, QueueDriver } from "./driver";

type Registration = { handler: JobHandler; concurrency: number; removeOnFail: number };
const POLL_INTERVAL_MS = 750;

export const VISIBILITY_TIMEOUT_MS = 5 * 60_000;

export class PgDriver implements QueueDriver {
  private instanceId = randomUUID();
  private regs = new Map<string, Registration>();
  private timers = new Map<string, NodeJS.Timeout>();
  private stopped = false;

  async enqueue(queue: string, data: JobData, opts: JobOpts): Promise<void> {
    const runAt = new Date(Date.now() + (opts.delayMs ?? 0));
    await db.job.create({
      data: { queue, data, maxAttempts: opts.attempts ?? 1, backoffMs: opts.backoffMs ?? 0, runAt },
    });
  }

  process(queue: string, handler: JobHandler, concurrency: number, removeOnFail = 500): void {
    this.regs.set(queue, { handler, concurrency, removeOnFail });
    const tick = async () => {
      if (this.stopped) return;
      try { await this.recoverStalled(queue); await this.runOnce(queue); } catch (err) { console.error(`[queue:pg] ${queue} poll error:`, err instanceof Error ? err.message : err); }
      if (!this.stopped) this.timers.set(queue, setTimeout(tick, POLL_INTERVAL_MS + Math.floor(Math.random() * 250)));
    };
    this.timers.set(queue, setTimeout(tick, POLL_INTERVAL_MS));
  }

  /** Resets `ACTIVE` rows for `queue` whose `lockedAt` is older than `visibilityMs` back to `PENDING`. Returns the count reclaimed. */
  async recoverStalled(queue: string, visibilityMs: number = VISIBILITY_TIMEOUT_MS): Promise<number> {
    const cutoff = new Date(Date.now() - visibilityMs);
    const res = await db.job.updateMany({
      where: { queue, state: "ACTIVE", lockedAt: { lt: cutoff } },
      data: { state: "PENDING", lockedAt: null, lockedBy: null },
    });
    return res.count;
  }

  private async trimFailed(queue: string, keep: number): Promise<void> {
    const stale = await db.job.findMany({ where: { queue, state: "FAILED" }, orderBy: { createdAt: "desc" }, skip: keep, select: { id: true } });
    if (stale.length) await db.job.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
  }

  /** Claims up to `concurrency` due jobs for `queue` (SKIP LOCKED), runs them, returns the count claimed. */
  async runOnce(queue: string): Promise<number> {
    const reg = this.regs.get(queue);
    if (!reg) return 0;
    const claimed = await db.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id FROM "Job" WHERE queue = $1 AND state = 'PENDING' AND "runAt" <= now()
         ORDER BY "runAt" FOR UPDATE SKIP LOCKED LIMIT $2`, queue, reg.concurrency);
      if (rows.length === 0) return [] as string[];
      const ids = rows.map((r) => r.id);
      await tx.job.updateMany({ where: { id: { in: ids } }, data: { state: "ACTIVE", lockedAt: new Date(), lockedBy: this.instanceId } });
      return ids;
    });
    let anyFailed = false;
    for (const id of claimed) { if (await this.runJob(id, reg.handler)) anyFailed = true; }
    if (anyFailed) await this.trimFailed(queue, reg.removeOnFail);
    return claimed.length;
  }

  /** Runs a single job by id. Returns true if the job ended in the FAILED state. */
  private async runJob(id: string, handler: JobHandler): Promise<boolean> {
    const job = await db.job.findUnique({ where: { id } });
    if (!job) return false;
    try {
      await handler({ data: job.data as JobData, attemptsMade: job.attemptsMade, opts: { attempts: job.maxAttempts } });
      await db.job.delete({ where: { id } });
      return false;
    } catch (err) {
      const attemptsMade = job.attemptsMade + 1;
      const message = err instanceof Error ? err.message : String(err);
      if (attemptsMade < job.maxAttempts) {
        const delay = job.backoffMs * Math.pow(2, attemptsMade - 1);
        await db.job.update({ where: { id }, data: { state: "PENDING", attemptsMade, runAt: new Date(Date.now() + delay), lockedAt: null, lockedBy: null, lastError: message } });
        return false;
      } else {
        await db.job.update({ where: { id }, data: { state: "FAILED", attemptsMade, lockedAt: null, lockedBy: null, lastError: message } });
        return true;
      }
    }
  }

  async upsertScheduler(): Promise<void> { /* Task 5 */ }
  async removeScheduler(): Promise<void> { /* Task 5 */ }

  async close(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
