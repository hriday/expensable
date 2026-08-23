import type { JobData, JobHandler } from "@/jobs/registry";

export type JobOpts = {
  attempts?: number;
  backoffMs?: number;
  removeOnComplete?: number;
  removeOnFail?: number;
  delayMs?: number;
};

export interface QueueDriver {
  enqueue(queue: string, data: JobData, opts: JobOpts): Promise<void>;
  process(queue: string, handler: JobHandler, concurrency: number, removeOnFail?: number): void;
  upsertScheduler(id: string, queue: string, everySec: number): Promise<void>;
  removeScheduler(id: string): Promise<void>;
  close(): Promise<void>;
}
