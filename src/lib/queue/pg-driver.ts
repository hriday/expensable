import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import type { JobData, JobHandler } from "@/jobs/registry";
import type { JobOpts, QueueDriver } from "./driver";

type Registration = { handler: JobHandler; concurrency: number };
const POLL_INTERVAL_MS = 750;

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

  process(queue: string, handler: JobHandler, concurrency: number): void {
    this.regs.set(queue, { handler, concurrency });
    const tick = async () => {
      if (this.stopped) return;
      try { await this.runOnce(queue); } catch (err) { console.error(`[queue:pg] ${queue} poll error:`, err instanceof Error ? err.message : err); }
      if (!this.stopped) this.timers.set(queue, setTimeout(tick, POLL_INTERVAL_MS + Math.floor(Math.random() * 250)));
    };
    this.timers.set(queue, setTimeout(tick, POLL_INTERVAL_MS));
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
    for (const id of claimed) await this.runJob(id, reg.handler);
    return claimed.length;
  }

  private async runJob(id: string, handler: JobHandler): Promise<void> {
    const job = await db.job.findUnique({ where: { id } });
    if (!job) return;
    try {
      await handler({ data: job.data as JobData, attemptsMade: job.attemptsMade, opts: { attempts: job.maxAttempts } });
      await db.job.delete({ where: { id } });
    } catch (err) {
      const attemptsMade = job.attemptsMade + 1;
      const message = err instanceof Error ? err.message : String(err);
      if (attemptsMade < job.maxAttempts) {
        const delay = job.backoffMs * Math.pow(2, attemptsMade - 1);
        await db.job.update({ where: { id }, data: { state: "PENDING", attemptsMade, runAt: new Date(Date.now() + delay), lockedAt: null, lockedBy: null, lastError: message } });
      } else {
        await db.job.update({ where: { id }, data: { state: "FAILED", attemptsMade, lockedAt: null, lockedBy: null, lastError: message } });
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
