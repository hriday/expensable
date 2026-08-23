import type { SendEmailKind } from "@/lib/queue";

// Discriminated union of every queue's payload shape. Handlers narrow on the fields that
// distinguish their own payload (e.g. `"receiptId" in job.data` for scan/fx, `"kind" in
// job.data` for send-email, `"bundleId" in job.data` for build-archive) instead of relying
// on `any`. poll-inbox carries no payload (its scheduler-created jobs pass `data: {}` -
// pollMailbox() takes no parameters) - `Record<string, never>` is the empty-object member.
export type JobData =
  | { receiptId: string }
  | { kind: Exclude<SendEmailKind, "inbound-rejected">; reportId: string }
  // Plan 16 Task 2: inbound-rejected carries a userId, not a reportId — there's no report
  // involved in "your forwarded email didn't contain a receipt".
  | { kind: "inbound-rejected"; userId: string }
  | { bundleId: string }
  | Record<string, never>;

// `attemptsMade`/`opts` are widened on so a dead-letter handler (send-email) can tell a
// final BullMQ attempt from a retry; existing processors simply ignore them.
export type JobHandler = (job: {
  data: JobData;
  attemptsMade: number;
  opts?: { attempts?: number };
}) => Promise<void>;

const processors = new Map<string, JobHandler>();

export function registerProcessor(queueName: string, fn: JobHandler) {
  processors.set(queueName, fn);
}

export function registeredProcessors(): ReadonlyMap<string, JobHandler> {
  return processors;
}
