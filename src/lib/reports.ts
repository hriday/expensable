import { ExpenseReport, Prisma, ReportStatus, ScanStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { resolveApprovers, resolveSecondApprovers } from "@/lib/approvals";
import { enqueueSendEmail } from "@/lib/queue";
import { getSettings } from "@/lib/settings";
import { receiptCadAmount, round2 } from "@/lib/finance";

export type ReportCreateInput = { name: string };
export type ReportPatch = { name?: string };
export type ReceiptSetPatch = { add?: string[]; remove?: string[] };

export async function createReport(actorId: string, input: ReportCreateInput): Promise<ExpenseReport> {
  return db.$transaction(async (tx) => {
    const report = await tx.expenseReport.create({
      data: { name: input.name, ownerId: actorId },
    });
    await tx.auditLog.create({
      data: {
        actorId,
        action: "report.create",
        targetType: "ExpenseReport",
        targetId: report.id,
        detail: { name: input.name },
      },
    });
    return report;
  });
}

export async function updateReport(actorId: string, reportId: string, patch: ReportPatch): Promise<ExpenseReport> {
  return db.$transaction(async (tx) => {
    const report = await tx.expenseReport.findUnique({ where: { id: reportId } });
    if (!report) throw new Error("not allowed: report not found");
    if (report.ownerId !== actorId) throw new Error("not allowed: you do not own this report");
    if (report.status !== ReportStatus.DRAFT) throw new Error("locked: this report has been submitted");

    const data: Prisma.ExpenseReportUpdateInput = {};
    if (patch.name !== undefined) data.name = patch.name;

    const updated = await tx.expenseReport.update({ where: { id: reportId }, data });
    await tx.auditLog.create({
      data: {
        actorId,
        action: "report.update",
        targetType: "ExpenseReport",
        targetId: reportId,
        detail: { changed: Object.keys(patch) },
      },
    });
    return updated;
  });
}

export async function setReportReceipts(
  actorId: string,
  reportId: string,
  patch: ReceiptSetPatch
): Promise<ExpenseReport> {
  return db.$transaction(async (tx) => {
    const report = await tx.expenseReport.findUnique({ where: { id: reportId } });
    if (!report) throw new Error("not allowed: report not found");
    if (report.ownerId !== actorId) throw new Error("not allowed: you do not own this report");
    if (report.status !== ReportStatus.DRAFT) throw new Error("locked: this report has been submitted");

    if (patch.add?.length) {
      // Pre-checks give a specific error message for the common cases, but they are not
      // themselves race-safe under READ COMMITTED: two concurrent filings of the same
      // receipt onto two different reports could both pass these reads. The updateMany
      // below is the atomic backstop — its `where` clause re-asserts every precondition,
      // and comparing `count` to the requested length catches (and rolls back) any receipt
      // that lost the race between the pre-check and the write.
      const found = await tx.receipt.findMany({ where: { id: { in: patch.add } } });
      const byId = new Map(found.map((r) => [r.id, r]));
      for (const receiptId of patch.add) {
        const receipt = byId.get(receiptId);
        if (!receipt) throw new Error("not allowed: receipt not found");
        if (receipt.ownerId !== actorId) throw new Error("not allowed: you do not own this receipt");
        if (receipt.reportId !== null) throw new Error("not allowed: receipt is already filed on a report");
        if (receipt.scanStatus !== ScanStatus.SCANNED) {
          throw new Error("not scanned: receipt must be scanned before it can be filed on a report");
        }
      }
      const result = await tx.receipt.updateMany({
        where: { id: { in: patch.add }, ownerId: actorId, reportId: null, scanStatus: ScanStatus.SCANNED },
        data: { reportId },
      });
      if (result.count !== patch.add.length) {
        throw new Error("one or more receipts could not be added (already filed, not yours, or not scanned)");
      }
    }

    if (patch.remove?.length) {
      await tx.receipt.updateMany({
        where: { id: { in: patch.remove }, reportId },
        data: { reportId: null },
      });
    }

    return tx.expenseReport.findUniqueOrThrow({ where: { id: reportId } });
  });
}

function assertReceiptsSubmittable(
  receipts: {
    id: string;
    scanStatus: ScanStatus;
    categoryId: string | null;
    reason: string | null;
    currency: string | null;
    homeAmount: { toString(): string } | null;
    merchant: string | null;
  }[]
): void {
  if (receipts.length === 0) {
    throw new Error("at least one receipt is required to submit a report");
  }
  if (receipts.some((r) => r.scanStatus !== ScanStatus.SCANNED)) {
    throw new Error("one or more receipts are still being scanned or not scanned");
  }
  if (receipts.some((r) => !r.categoryId)) {
    throw new Error("every receipt needs a category before you can submit");
  }
  if (receipts.some((r) => !r.reason || r.reason.trim() === "")) {
    throw new Error("every receipt needs a reason before you can submit");
  }
  // A non-CAD receipt without a homeAmount hasn't had its FX conversion completed yet
  // (see fetch-fx-rate job) — submitting now would lock in a report total that's missing
  // that receipt's converted amount.
  const fxPending = receipts.find((r) => r.currency && r.currency !== "CAD" && r.homeAmount == null);
  if (fxPending) {
    throw new Error(
      `receipt ${fxPending.merchant ?? fxPending.id} is awaiting its exchange rate — try again shortly`
    );
  }
}

export async function submitReport(actorId: string, reportId: string): Promise<ExpenseReport> {
  const submitted = await db.$transaction(async (tx) => {
    const report = await tx.expenseReport.findUnique({
      where: { id: reportId },
      include: { receipts: true },
    });
    if (!report) throw new Error("not allowed: report not found");
    if (report.ownerId !== actorId) throw new Error("not allowed: you do not own this report");
    if (report.status !== ReportStatus.DRAFT) throw new Error("locked: this report has been submitted");

    assertReceiptsSubmittable(report.receipts);

    // A submitter who is themself in their own resolved approver set (e.g. a
    // manager-less FINANCE user, where resolveApprovers falls back to "every FINANCE
    // user" and they are one) cannot approve their own report — so they don't count
    // as an approver for the purposes of this guard.
    const approvers = await resolveApprovers(report.ownerId, tx);
    if (approvers.filter((a) => a.id !== actorId).length === 0) {
      throw new Error("no approver could be found for this report");
    }

    // Re-validate against a fresh read immediately before flipping status: a concurrent
    // receipt edit is still permitted (under READ COMMITTED) while this report reads as
    // DRAFT, so a reason/scanStatus could have been invalidated between the check above
    // and here. The status flip itself is also made conditional (WHERE status = DRAFT)
    // below so a concurrent double-submit loses the race instead of both succeeding.
    const freshReceipts = await tx.receipt.findMany({ where: { reportId } });
    assertReceiptsSubmittable(freshReceipts);

    // Plan 12 (configurable approval rules): auto-approve threshold. Evaluated here —
    // AFTER the fresh in-transaction revalidation pass above, so a threshold check never
    // runs against stale/invalidated receipt data. OFF (settings.autoApproveThresholdCad
    // null) reproduces today's SUBMITTED flip exactly. Reuses receiptCadAmount (the same
    // CAD summation finance surfaces use — see audit-view.ts/sage.ts) rather than
    // duplicating the Σ(homeAmount ?? total) logic. round2 wraps the *sum* (not just each
    // addend — receiptCadAmount already rounds those) because summing several already-2dp
    // floats can still drift past 2 decimal places (0.07 + 0.08 = 0.15000000000000002),
    // which would wrongly fail an exact-boundary ≤ comparison without this.
    const settings = await getSettings(tx);
    let autoApprove = false;
    let totalCad = 0;
    let thresholdCad = 0;
    if (settings.autoApproveThresholdCad) {
      thresholdCad = Number(settings.autoApproveThresholdCad);
      totalCad = round2(freshReceipts.reduce((sum, r) => sum + receiptCadAmount(r), 0));
      autoApprove = totalCad <= thresholdCad;
    }

    const now = new Date();
    const flipped = await tx.expenseReport.updateMany({
      where: { id: reportId, status: ReportStatus.DRAFT },
      data: autoApprove
        ? {
            status: ReportStatus.APPROVED,
            submittedAt: now,
            decidedAt: now,
            approverComment: `Auto-approved by policy (≤ $${settings.autoApproveThresholdCad})`,
          }
        : { status: ReportStatus.SUBMITTED, submittedAt: now },
    });
    if (flipped.count !== 1) {
      throw new Error("locked: this report has been submitted");
    }

    await tx.auditLog.create({
      data: {
        actorId,
        action: "report.submit",
        targetType: "ExpenseReport",
        targetId: reportId,
        // autoApproved flags this entry so a reader doesn't infer from approverIds alone
        // that an approver was actually notified — they weren't (see report.auto_approved
        // below and the post-transaction email branch, which skips report-submitted).
        detail: { approverIds: approvers.map((a) => a.id), autoApproved: autoApprove },
      },
    });

    if (autoApprove) {
      await tx.auditLog.create({
        data: {
          actorId: null,
          action: "report.auto_approved",
          targetType: "ExpenseReport",
          targetId: reportId,
          detail: { thresholdCad, totalCad },
        },
      });
    }

    return tx.expenseReport.findUniqueOrThrow({ where: { id: reportId } });
  });

  if (submitted.status === ReportStatus.APPROVED) {
    // Auto-approved: no approver was ever in the loop, so skip the "report-submitted"
    // (approver-facing) email entirely and notify the submitter directly instead, reusing
    // decideReport's exact "report-decided" queue/template path (reportDecidedEmail reads
    // report.status/approverComment generically — it doesn't name an approver — so it
    // renders sensibly here without any template changes).
    try {
      await enqueueSendEmail("report-decided", reportId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[reports] failed to enqueue report-decided email for auto-approved report ${reportId}:`, err);
      await db.auditLog.create({
        data: {
          actorId,
          action: "email.failed",
          targetType: "ExpenseReport",
          targetId: reportId,
          detail: { to: "unqueued", subject: "report-decided", error: message },
        },
      });
    }
    return submitted;
  }

  try {
    await enqueueSendEmail("report-submitted", reportId);
  } catch (err) {
    // Enqueueing is best-effort from the submitter's point of view: the report is
    // already committed SUBMITTED, so a queue outage shouldn't fail the request. Leave
    // an audit trail so the failure is visible (and can be manually followed up on)
    // instead of silently vanishing.
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[reports] failed to enqueue report-submitted email for report ${reportId}:`, err);
    await db.auditLog.create({
      data: {
        actorId,
        action: "email.failed",
        targetType: "ExpenseReport",
        targetId: reportId,
        detail: { to: "unqueued", subject: "report-submitted", error: message },
      },
    });
  }
  return submitted;
}

export async function reopenReport(actorId: string, reportId: string): Promise<ExpenseReport> {
  return db.$transaction(async (tx) => {
    const report = await tx.expenseReport.findUnique({ where: { id: reportId } });
    if (!report) throw new Error("not allowed: report not found");
    if (report.ownerId !== actorId) throw new Error("not allowed: you do not own this report");
    if (report.status !== ReportStatus.REJECTED) throw new Error("only rejected reports can be reopened");

    const updated = await tx.expenseReport.update({
      where: { id: reportId },
      // Plan 14 (dual approval): clear any first-approval state along with the status flip —
      // a reopened, re-edited, re-submitted report starts its approval flow fresh, so a
      // stale firstApprovedById from the rejected round can't linger and short-circuit
      // straight to "pending second approval" on the next submit/decide.
      data: { status: ReportStatus.DRAFT, firstApprovedById: null, firstApprovedAt: null },
    });
    await tx.auditLog.create({
      data: {
        actorId,
        action: "report.reopen",
        targetType: "ExpenseReport",
        targetId: reportId,
        detail: {},
      },
    });
    return updated;
  });
}

/**
 * Permanently deletes a report the actor owns, provided it isn't APPROVED (Plan 14 Task 1 —
 * widens Plan 11's draft-only rule, which additionally required `submittedAt: null`, to any
 * non-approved status: DRAFT, SUBMITTED, or REJECTED). Owner only — no admin/finance/approver
 * path, same as reopenReport's ownership-only authorization. Deleting an in-flight
 * (SUBMITTED) or decided-but-rejected report is permanent — its receipts are unfiled, not
 * deleted, so the owner can re-file them onto a new report.
 *
 * Inside one `$transaction` (mirrors submitReport/decideReport's conditional-updateMany race
 * guard shape):
 *  - load the report — missing it OR a different owner both throw the exact same "not found"
 *    message (mapped to 404 by the route), so an unauthorized caller can't distinguish "wrong
 *    id" from "exists, but not yours to touch" — true existence-hiding (same message, same
 *    code path, not just the same status code).
 *  - detach every receipt on the report (`reportId: null`) so they return to the owner's
 *    unfiled queue rather than being deleted themselves.
 *  - audit `report.delete` with `{status, receiptCount, name}` BEFORE the delete itself — the
 *    audit row survives regardless of what happens next (AuditLog.targetId is a plain string,
 *    not an FK to ExpenseReport).
 *  - the actual delete is a conditional `deleteMany` keyed on id + ownerId + status still
 *    being one of DRAFT/SUBMITTED/REJECTED. This is the ONLY status gate — there is no
 *    separate up-front "already APPROVED" check, so an already-APPROVED report and a report
 *    that becomes APPROVED mid-transaction (a concurrent decideReport) are rejected exactly
 *    the same way: the conditional delete matches zero rows, and `count !== 1` throws
 *    /locked/, which rolls back the WHOLE transaction — including the receipt detach and
 *    audit write above — so a losing delete never leaves a half-applied state, and a
 *    concurrent approve always wins cleanly.
 */
export async function deleteReport(actorId: string, reportId: string): Promise<void> {
  await db.$transaction(async (tx) => {
    const report = await tx.expenseReport.findUnique({ where: { id: reportId } });
    if (!report || report.ownerId !== actorId) {
      throw new Error("not found: report not found");
    }

    const detached = await tx.receipt.updateMany({
      where: { reportId },
      data: { reportId: null },
    });

    await tx.auditLog.create({
      data: {
        actorId,
        action: "report.delete",
        targetType: "ExpenseReport",
        targetId: reportId,
        detail: { status: report.status, receiptCount: detached.count, name: report.name },
      },
    });

    const deleted = await tx.expenseReport.deleteMany({
      where: {
        id: reportId,
        ownerId: actorId,
        status: { in: [ReportStatus.DRAFT, ReportStatus.SUBMITTED, ReportStatus.REJECTED] },
      },
    });
    if (deleted.count !== 1) {
      throw new Error("locked: this report can no longer be deleted");
    }
  });
}

export async function listMyReports(userId: string) {
  const reports = await db.expenseReport.findMany({
    where: { ownerId: userId },
    // paidAt/paidById are finance-facing (see getReportForUser/the reports/[id] route,
    // which gate them to FINANCE/ADMIN) — this is the owner's own report list, so omit
    // them here rather than let them ride along unfiltered.
    omit: { paidAt: true, paidById: true },
    include: { receipts: { select: { total: true, homeAmount: true } } },
    orderBy: { createdAt: "desc" },
  });
  return reports.map(({ receipts, ...report }) => ({
    ...report,
    receiptCount: receipts.length,
    total: receipts.reduce((sum, r) => sum + Number(r.homeAmount ?? r.total ?? 0), 0),
  }));
}

export async function getReportForUser(user: { id: string; role: string }, reportId: string) {
  const report = await db.expenseReport.findUnique({
    where: { id: reportId },
    include: {
      receipts: {
        include: {
          taxes: true,
          category: true,
          entity: true,
          trip: { select: { name: true, startDate: true, createdAt: true, owner: { select: { email: true } } } },
        },
        orderBy: { createdAt: "asc" },
      },
      owner: { select: { id: true, displayName: true, email: true, managerId: true } },
      paidBy: { select: { displayName: true } },
      // Plan 14 (dual approval): who gave the first approval, for the "First approved by
      // <name> — awaiting second approval" line on the report/approval detail pages.
      // Additive — every existing caller ignores the extra field.
      firstApprovedBy: { select: { displayName: true } },
    },
  });
  if (!report) return null;

  const isOwner = report.ownerId === user.id;
  const isFinanceOrAdmin = user.role === "FINANCE" || user.role === "ADMIN";
  // L2 (Plan 23 batch 5): a DRAFT report is the owner's private, unsubmitted work-in-progress
  // — the manager's read grant only applies once it's actually been submitted (or beyond),
  // same as canDecide already requires status === SUBMITTED to decide it. Without this gate a
  // manager could open a subordinate's still-being-edited draft (incomplete receipts,
  // unfinished reasons/categories) via the report id alone.
  const isDirectApprover = report.status !== ReportStatus.DRAFT && report.owner.managerId === user.id;
  // Plan 14: a pending-second report's resolved second approver (grand-manager, or the
  // FINANCE fallback) also needs read access — otherwise they'd 404 opening the approval
  // detail page for a report they're actually entitled to decide (canDecide's stage-2
  // grant). Only checked once a first approval exists; before that there's no "second
  // approver" to resolve yet.
  let isSecondApprover = false;
  if (report.firstApprovedById) {
    const secondApprovers = await resolveSecondApprovers(report.ownerId, report.firstApprovedById);
    isSecondApprover = secondApprovers.some((approver) => approver.id === user.id);
  }
  if (!isOwner && !isFinanceOrAdmin && !isDirectApprover && !isSecondApprover) return null;

  return report;
}
