import { Queue, JobsOptions } from "bullmq";

export const QUEUE_SCAN = "scan-receipt";
export const QUEUE_FX = "fetch-fx-rate";
export const QUEUE_EMAIL = "send-email";
export const QUEUE_NOTIFY = "send-notification";
export const QUEUE_BUILD_ARCHIVE = "build-archive";
export const QUEUE_POLL_INBOX = "poll-inbox";

export type SendEmailKind = "report-submitted" | "report-decided" | "report-first-approved" | "inbound-rejected";

export function connectionOptions(): Record<string, string | number | boolean | object> {
  const url = new URL(process.env.REDIS_URL ?? "redis://localhost:6380");
  const opts: Record<string, string | number | boolean | object> = { host: url.hostname, port: Number(url.port || 6379) };
  if (url.username) opts.username = url.username;
  if (url.password) opts.password = url.password;
  if (url.protocol === "rediss:") opts.tls = {};
  return opts;
}

const queues = new Map<string, Queue>();
function queue(name: string): Queue {
  let q = queues.get(name);
  if (!q) {
    q = new Queue(name, { connection: connectionOptions() });
    queues.set(name, q);
  }
  return q;
}

const SCAN_OPTS: JobsOptions = { attempts: 3, backoff: { type: "exponential", delay: 5000 }, removeOnComplete: 100, removeOnFail: 500 };
const FX_OPTS: JobsOptions = { attempts: 5, backoff: { type: "exponential", delay: 30000 }, removeOnComplete: 100, removeOnFail: 500 };
const EMAIL_OPTS: JobsOptions = { attempts: 5, backoff: { type: "exponential", delay: 30000 }, removeOnComplete: 100, removeOnFail: 500 };
const NOTIFY_OPTS: JobsOptions = { attempts: 3, backoff: { type: "exponential", delay: 15000 }, removeOnComplete: 100, removeOnFail: 500 };
// A build's own status (PENDING/BUILDING/READY/FAILED) already lives on the ArchiveBundle
// row, and a retry would re-run the whole zip build from scratch — keep attempts low so a
// hard failure (e.g. a genuinely corrupt receipt file) surfaces as FAILED promptly instead
// of retrying for minutes against something that won't self-heal.
const BUILD_ARCHIVE_OPTS: JobsOptions = { attempts: 2, backoff: { type: "exponential", delay: 30000 }, removeOnComplete: 20, removeOnFail: 100 };
// No `attempts`/`backoff`: a missed poll just means the next scheduled tick (default 60s
// later) picks up whatever's still unread - retrying the same tick adds nothing.
const POLL_INBOX_OPTS: JobsOptions = { removeOnComplete: 20, removeOnFail: 50 };
// Fixed id for the single repeatable poll-inbox scheduler (see upsertPollInboxScheduler) -
// stable across restarts so upsertJobScheduler updates the same scheduler instead of
// creating a duplicate one every time the worker boots.
const POLL_INBOX_SCHEDULER_ID = "poll-inbox-scheduler";

export async function enqueueScanReceipt(receiptId: string) {
  await queue(QUEUE_SCAN).add("scan", { receiptId }, SCAN_OPTS);
}

export async function enqueueFetchFxRate(receiptId: string) {
  await queue(QUEUE_FX).add("fx", { receiptId }, FX_OPTS);
}

export async function enqueueSendEmail(kind: Exclude<SendEmailKind, "inbound-rejected">, reportId: string) {
  await queue(QUEUE_EMAIL).add("email", { kind, reportId }, EMAIL_OPTS);
}

// Plan 16 Task 2: unlike every other send-email kind, an inbound-rejection notice isn't
// about a report at all — there's no report in play, just the user whose forwarded email
// didn't yield a receipt — so this takes a userId instead of a reportId on a distinct job
// shape (see JobData in src/jobs/registry.ts).
export async function enqueueInboundRejectedEmail(userId: string) {
  await queue(QUEUE_EMAIL).add("email", { kind: "inbound-rejected" as const, userId }, EMAIL_OPTS);
}

export async function enqueueSendNotification(receiptId: string) {
  await queue(QUEUE_NOTIFY).add("notify", { receiptId }, NOTIFY_OPTS);
}

export async function enqueueBuildArchive(bundleId: string) {
  await queue(QUEUE_BUILD_ARCHIVE).add("build-archive", { bundleId }, BUILD_ARCHIVE_OPTS);
}

/**
 * Upserts the single repeatable poll-inbox job scheduler (BullMQ v5 Job Schedulers API),
 * keyed on a fixed id so calling this again (e.g. on every worker boot) updates the
 * existing scheduler's interval instead of creating a duplicate one - the caller doesn't
 * need to know whether a scheduler already exists.
 */
export async function upsertPollInboxScheduler(intervalSec: number): Promise<void> {
  await queue(QUEUE_POLL_INBOX).upsertJobScheduler(
    POLL_INBOX_SCHEDULER_ID,
    { every: intervalSec * 1000 },
    { name: "poll-inbox", data: {}, opts: POLL_INBOX_OPTS }
  );
}

/** Removes the poll-inbox scheduler if one exists. A no-op (no error) if it doesn't -
 * safe to call unconditionally on every worker boot when polling is disabled. */
export async function removePollInboxScheduler(): Promise<void> {
  await queue(QUEUE_POLL_INBOX).removeJobScheduler(POLL_INBOX_SCHEDULER_ID);
}

/**
 * Per-queue BullMQ Worker concurrency, used by src/worker.ts's worker-creation loop.
 * poll-inbox MUST run at concurrency 1: `pollMailbox()` dedupes/reprocesses via a single
 * `InboundEmail` row per message (see src/lib/mailbox-poll.ts), so two poll runs executing
 * at once would race - the second run's P2002-on-the-first-run's-still-PENDING-row branch
 * reprocesses messages the first run is still actively working on, double-creating
 * receipts. That race is real: BullMQ's repeatable scheduler starts the next tick as soon
 * as a job is *picked up*, not once it completes, so a poll that runs longer than
 * EMAIL_POLL_INTERVAL_SEC (a slow Graph call, a large batch) would otherwise overlap the
 * next one under concurrency>1. Every other queue processes independent, unrelated jobs
 * with no such overlap hazard, so they keep the higher default throughput.
 */
export function workerConcurrency(queueName: string): number {
  return queueName === QUEUE_POLL_INBOX ? 1 : 2;
}

const DEFAULT_POLL_INTERVAL_SEC = 60;

/**
 * Parses EMAIL_POLL_INTERVAL_SEC, falling back to the 60s default (with a single warning)
 * for anything that isn't a positive, finite number. Guards specifically against a
 * zero/negative value: `Number("-5")` is truthy and would sail through
 * `upsertJobScheduler`'s `{ every: intervalSec * 1000 }`, which BullMQ clamps to a ~0ms
 * repeat delay - a hot loop re-running pollMailbox continuously - rather than erroring.
 */
export function resolvePollIntervalSec(raw: string | undefined): number {
  const parsed = Number(raw ?? DEFAULT_POLL_INTERVAL_SEC);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    console.warn(`[worker] invalid EMAIL_POLL_INTERVAL_SEC ("${raw}") - falling back to ${DEFAULT_POLL_INTERVAL_SEC}s`);
    return DEFAULT_POLL_INTERVAL_SEC;
  }
  return parsed;
}

export async function closeQueues(): Promise<void> {
  for (const q of queues.values()) {
    await q.close();
  }
  queues.clear();
}
