import { SMTPServer } from "smtp-server";
import { assertRequiredEnv } from "./lib/env";
import { upsertPollInboxScheduler, removePollInboxScheduler, workerConcurrency, resolvePollIntervalSec } from "./lib/queue";
import { selectDriver } from "./lib/queue/index";
import { registeredProcessors } from "./jobs/registry";
import { startInboundSmtp } from "./inbound-smtp";
import { closeEmailPdfBrowser } from "./lib/email-pdf";
// Job modules self-register on import.
import "./jobs/build-archive";
import "./jobs/fetch-fx-rate";
import "./jobs/poll-inbox";
import "./jobs/scan-receipt";
import "./jobs/send-email";
import "./jobs/send-notification";

// Boot-time env validation (Plan 23 / H1) — fail fast before standing up any queue
// workers or the inbound SMTP listener.
assertRequiredEnv();

// Driver-agnostic (Plan 2026-08-23, Task 7): this process is what an operator runs under
// WORKER_MODE=external, on either the Redis (BullMqDriver) or Postgres (PgDriver) driver —
// selectDriver() resolves which one from QUEUE_DRIVER/REDIS_URL, same as the web process's
// embedded worker (src/lib/queue/embedded-worker.ts) does.
const driver = selectDriver();
for (const [queueName, handler] of registeredProcessors()) {
  driver.process(queueName, handler, workerConcurrency(queueName));
  console.log(`[worker] listening on ${queueName}`);
}

let inboundSmtp: SMTPServer | null = null;
if (process.env.SMTP_INBOUND_ENABLED === "1") {
  const port = Number(process.env.SMTP_INBOUND_PORT ?? 2525);
  inboundSmtp = startInboundSmtp(port);
  console.log(`[worker] inbound SMTP listening on ${port}`);
}

// Job Schedulers API (BullMQ v5) upsert/remove is idempotent by a fixed scheduler id, so
// this converges to exactly one scheduler (enabled) or zero (disabled) on every boot,
// regardless of which way the env flipped since the last restart. No top-level await here
// (this file is transpiled/run as CJS via tsx - the package isn't "type": "module") -
// an async IIFE instead.
(async () => {
  if (process.env.EMAIL_POLL_ENABLED === "1") {
    const intervalSec = resolvePollIntervalSec(process.env.EMAIL_POLL_INTERVAL_SEC);
    await upsertPollInboxScheduler(intervalSec);
    console.log(`[worker] mailbox polling enabled every ${intervalSec}s`);
  } else {
    await removePollInboxScheduler();
    console.log("[worker] mailbox polling disabled");
  }
})().catch((err) => {
  console.error("[worker] failed to sync mailbox poll scheduler:", err);
  process.exit(1);
});

async function shutdown() {
  await driver.close();
  if (inboundSmtp) await new Promise<void>((resolve) => inboundSmtp!.close(() => resolve()));
  // Plan 17: releases the lazily-launched per-process Chromium instance (if one was ever
  // launched) — a no-op, and never throws, when email-body PDF rendering was never used.
  await closeEmailPdfBrowser();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
