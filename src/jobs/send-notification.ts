import { ReceiptSource, ScanStatus } from "@prisma/client";
import { registerProcessor, JobHandler } from "./registry";
import { QUEUE_NOTIFY } from "@/lib/queue";
import { db } from "@/lib/db";
import { sendSms } from "@/lib/sms";
import { sendEmail } from "@/lib/email/smtp2go";
import { receiptScannedEmail } from "@/lib/email/templates";
import { formatMoney } from "@/lib/format";

function appUrl(): string {
  return process.env.APP_URL ?? "http://localhost:3000";
}

/**
 * Builds the SMS confirmation copy. Mirrors `receiptScannedEmail`'s branching (SCANNED
 * summary vs. FAILED "enter it manually" nudge) so both channels read as one message.
 */
function smsCopy(receipt: { scanStatus: ScanStatus; merchant: string | null; total: unknown; currency: string | null }): string {
  if (receipt.scanStatus === ScanStatus.FAILED) {
    return `We couldn't read that receipt — open ${appUrl()} to enter it manually.`;
  }
  const merchant = receipt.merchant ?? "your receipt";
  const amount = receipt.total != null && receipt.currency ? formatMoney(String(receipt.total), receipt.currency) : null;
  // When total/currency is missing, omit the amount segment entirely rather than leaving a
  // dangling comma (e.g. "Got it — Tim Hortons, . It's waiting...").
  return amount ? `Got it — ${merchant}, ${amount}. It's waiting in your receipts.` : `Got it — ${merchant}. It's waiting in your receipts.`;
}

export const processSendNotificationJob: JobHandler = async (job) => {
  if (!("receiptId" in job.data)) throw new Error("send-notification: unexpected job payload");
  const { receiptId } = job.data;

  try {
    const receipt = await db.receipt.findUniqueOrThrow({ where: { id: receiptId }, include: { owner: true } });

    if (receipt.source === ReceiptSource.SMS) {
      if (receipt.owner.phone) {
        await sendSms(receipt.owner.phone, smsCopy(receipt));
      }
      // No verified phone: skip silently — there's no channel to notify on.
    } else if (receipt.source === ReceiptSource.EMAIL) {
      const content = await receiptScannedEmail(receipt, receipt.owner);
      await sendEmail({ to: [receipt.owner.email], subject: content.subject, html: content.html, text: content.text });
    }
    // WEB-sourced receipts are seen live in the app; no notification needed.
  } catch (err) {
    // Never let a failed notification silently vanish: on the final BullMQ attempt, leave
    // a dead-letter audit record so admins can see (and manually follow up on) the failure.
    const attempts = job.opts?.attempts ?? 1;
    const isFinalAttempt = job.attemptsMade + 1 >= attempts;
    if (isFinalAttempt) {
      await db.auditLog.create({
        data: {
          action: "notification.failed",
          targetType: "Receipt",
          targetId: receiptId,
          detail: { error: err instanceof Error ? err.message : String(err) },
        },
      });
    }
    throw err;
  }
};

registerProcessor(QUEUE_NOTIFY, processSendNotificationJob);
