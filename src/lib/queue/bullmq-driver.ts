import { Queue, Worker, JobsOptions } from "bullmq";
import { connectionOptions } from "@/lib/queue";
import type { JobData, JobHandler } from "@/jobs/registry";
import type { JobOpts, QueueDriver } from "./driver";

export function toBullJobsOptions(opts: JobOpts): JobsOptions {
  const out: JobsOptions = {};
  if (opts.attempts !== undefined) out.attempts = opts.attempts;
  if (opts.backoffMs) out.backoff = { type: "exponential", delay: opts.backoffMs };
  if (opts.removeOnComplete !== undefined) out.removeOnComplete = opts.removeOnComplete;
  if (opts.removeOnFail !== undefined) out.removeOnFail = opts.removeOnFail;
  if (opts.delayMs !== undefined) out.delay = opts.delayMs;
  return out;
}

export class BullMqDriver implements QueueDriver {
  private queues = new Map<string, Queue>();
  private workers: Worker[] = [];
  private SCHEDULER_INTERVAL_KEY = "poll-inbox-scheduler";

  private queue(name: string): Queue {
    let q = this.queues.get(name);
    if (!q) { q = new Queue(name, { connection: connectionOptions() }); this.queues.set(name, q); }
    return q;
  }

  async enqueue(queue: string, data: JobData, opts: JobOpts): Promise<void> {
    await this.queue(queue).add(queue, data, toBullJobsOptions(opts));
  }

  process(queue: string, handler: JobHandler, concurrency: number, _removeOnFail?: number): void {
    const w = new Worker(queue, async (job) => handler({ data: job.data, attemptsMade: job.attemptsMade, opts: { attempts: job.opts?.attempts } }),
      { connection: connectionOptions(), concurrency });
    w.on("failed", (job, err) => console.error(`[worker] ${queue} job ${job?.id} failed:`, err.message));
    w.on("error", (err) => console.error(`[worker] ${queue} error:`, err.message));
    this.workers.push(w);
  }

  async upsertScheduler(id: string, queue: string, everySec: number): Promise<void> {
    await this.queue(queue).upsertJobScheduler(id, { every: everySec * 1000 }, { name: queue, data: {}, opts: { removeOnComplete: 20, removeOnFail: 50 } });
  }

  async removeScheduler(id: string): Promise<void> {
    // removeJobScheduler needs a queue; poll-inbox is the only scheduler — use its queue.
    await this.queue("poll-inbox").removeJobScheduler(id);
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.close()));
    for (const q of this.queues.values()) await q.close();
    this.workers = [];
    this.queues.clear();
  }
}
