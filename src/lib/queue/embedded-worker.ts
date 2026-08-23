import { selectDriver } from "./index";
import { registeredProcessors } from "@/jobs/registry";
import { workerConcurrency, resolvePollIntervalSec, QUEUE_POLL_INBOX } from "@/lib/queue";

let started = false;
let stopHandle: (() => Promise<void>) | null = null;

export async function startEmbeddedWorker(): Promise<() => Promise<void>> {
  if (started && stopHandle) return stopHandle;
  started = true;
  // Job modules self-register on import (mirror src/worker.ts's import list).
  await import("@/jobs/build-archive"); await import("@/jobs/fetch-fx-rate"); await import("@/jobs/poll-inbox");
  await import("@/jobs/scan-receipt"); await import("@/jobs/send-email"); await import("@/jobs/send-notification");
  const driver = selectDriver();
  for (const [queue, handler] of registeredProcessors()) driver.process(queue, handler, workerConcurrency(queue));
  if (process.env.EMAIL_POLL_ENABLED === "1") {
    await driver.upsertScheduler("poll-inbox-scheduler", QUEUE_POLL_INBOX, resolvePollIntervalSec(process.env.EMAIL_POLL_INTERVAL_SEC));
  }
  let smtpClose: (() => Promise<void>) | null = null;
  if (process.env.SMTP_INBOUND_ENABLED === "1") {
    const { startInboundSmtp } = await import("@/inbound-smtp");
    const server = startInboundSmtp(Number(process.env.SMTP_INBOUND_PORT ?? 2525));
    smtpClose = () => new Promise<void>((res) => server.close(() => res()));
  }
  stopHandle = async () => {
    await driver.removeScheduler("poll-inbox-scheduler").catch(() => {});
    await driver.close();
    if (smtpClose) await smtpClose();
    const { closeEmailPdfBrowser } = await import("@/lib/email-pdf");
    await closeEmailPdfBrowser();
  };
  return stopHandle;
}

export function __resetEmbeddedForTest(): void { started = false; stopHandle = null; }
