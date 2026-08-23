import { registerProcessor, JobHandler } from "./registry";
import { QUEUE_EMAIL } from "@/lib/queue";
import { db } from "@/lib/db";
import { resolveApprovers, resolveSecondApprovers } from "@/lib/approvals";
import { sendEmail } from "@/lib/email/smtp2go";
import {
  reportSubmittedEmail,
  reportDecidedEmail,
  reportFirstApprovedEmail,
  inboundRejectedEmail,
} from "@/lib/email/templates";

export const processSendEmailJob: JobHandler = async (job) => {
  if (!("kind" in job.data)) throw new Error("send-email: unexpected job payload (missing kind/reportId)");
  const { kind } = job.data;

  // Plan 16 Task 2: inbound-rejected is keyed on a userId, not a reportId — every other
  // kind below shares one report-centric code path, so this branches out on its own before
  // that path ever destructures `reportId` off job.data.
  if (kind === "inbound-rejected") {
    const { userId } = job.data;
    let to: string[] = [];
    let subject = "";
    try {
      const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
      to = [user.email];
      const content = await inboundRejectedEmail(user);
      subject = content.subject;
      await sendEmail({ to, subject: content.subject, html: content.html, text: content.text });
    } catch (err) {
      const attempts = job.opts?.attempts ?? 1;
      const isFinalAttempt = job.attemptsMade + 1 >= attempts;
      if (isFinalAttempt) {
        await db.auditLog.create({
          data: {
            actorId: null,
            action: "email.failed",
            targetType: "User",
            targetId: userId,
            detail: { to, subject, error: err instanceof Error ? err.message : String(err) },
          },
        });
      }
      throw err;
    }
    return;
  }

  const { reportId } = job.data;
  let to: string[] = [];
  let subject = "";

  try {
    const report = await db.expenseReport.findUniqueOrThrow({
      where: { id: reportId },
      include: { receipts: { include: { category: true } }, owner: true },
    });

    let content: { subject: string; html: string; text: string };
    if (kind === "report-submitted") {
      const approvers = await resolveApprovers(report.ownerId);
      // A manager-less FINANCE owner resolves as their own approver (resolveApprovers
      // falls back to "every FINANCE user"). Exclude the owner from both the recipient
      // list and the greeting pick — self-approval isn't allowed, so they shouldn't get
      // a "please approve your own report" email either.
      const externalApprovers = approvers.filter((a) => a.id !== report.ownerId);
      if (externalApprovers.length === 0) {
        // resolveApprovers is re-checked at send time (it was already checked at submit
        // time), so a report can only reach this if the manager was removed/demoted, or
        // the only resolvable approver was the owner themself, between submit and send.
        // Fail loudly with a clear dead-letter detail rather than crashing on
        // `externalApprovers[0]` being undefined.
        throw new Error("no approvers resolvable at send time");
      }
      to = externalApprovers.map((a) => a.email);
      content = await reportSubmittedEmail(report, report.owner, externalApprovers[0]);
    } else if (kind === "report-first-approved") {
      if (!report.firstApprovedById) {
        // Shouldn't happen (decideReport only ever enqueues this kind right after stamping
        // firstApprovedById in the same transaction) — fail loudly rather than resolve an
        // empty/nonsensical recipient set.
        throw new Error("report-first-approved: firstApprovedById is unset at send time");
      }
      const secondApprovers = await resolveSecondApprovers(report.ownerId, report.firstApprovedById);
      if (secondApprovers.length === 0) {
        // Re-checked at send time (already implicitly checked at decide time via canDecide's
        // stage-1 authorization) — a report can only reach this if the grand-manager/FINANCE
        // roster changed between the first approval and send. Fail loudly with a clear
        // dead-letter detail rather than crashing on secondApprovers[0] being undefined.
        throw new Error("no second approvers resolvable at send time");
      }
      to = secondApprovers.map((a) => a.email);
      content = await reportFirstApprovedEmail(report, report.owner, secondApprovers[0]);
    } else {
      to = [report.owner.email];
      content = await reportDecidedEmail(report, report.owner);
    }
    subject = content.subject;

    await sendEmail({ to, subject: content.subject, html: content.html, text: content.text });
  } catch (err) {
    // Never let a failed email silently vanish: on the final BullMQ attempt, leave a
    // dead-letter audit record so admins can see (and manually follow up on) the failure.
    const attempts = job.opts?.attempts ?? 1;
    const isFinalAttempt = job.attemptsMade + 1 >= attempts;
    if (isFinalAttempt) {
      await db.auditLog.create({
        data: {
          action: "email.failed",
          targetType: "ExpenseReport",
          targetId: reportId,
          detail: { to, subject, error: err instanceof Error ? err.message : String(err) },
        },
      });
    }
    throw err;
  }
};

registerProcessor(QUEUE_EMAIL, processSendEmailJob);
