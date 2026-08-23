import { ReportStatus } from "@prisma/client";
import { db } from "@/lib/db";

/**
 * Flips a report's paid state. Payment itself happens out of band (Sage handles the
 * actual disbursement); this just records that finance marked it paid/unpaid, with an
 * audit trail for both directions.
 *
 * `paid: true` requires the report be APPROVED, already Sage-exported, and not already
 * paid — mirrors buildSageExport/decideReport's atomic conditional-updateMany pattern:
 * the WHERE re-asserts every precondition, so a concurrent double-mark can't both land.
 * Comparing `count` to 1 catches the loser (whether that's a genuine race or the report
 * simply not being in an eligible state to begin with) and rolls back — no stamp, no
 * audit.
 *
 * `paid: false` (undo) requires the report currently be paid (paidAt not null).
 *
 * M3 fix (self-dealing, Plan 23 batch 5): the report's OWNER can never mark (or unmark)
 * their own report paid, even holding FINANCE/ADMIN — checked first, before either
 * conditional-updateMany branch below, on a fresh in-transaction read. Same owner-first-
 * then-everything-else ordering precedent as recategorizeReceipt (src/lib/recategorize.ts)
 * and reassignReceiptEntity (src/lib/reassign-entity.ts): no self-approval survives a role
 * that can also turn the approval rule off for itself, so self-payment must be rejected
 * unconditionally, not just gated behind a threshold setting. A missing report id is left to
 * the existing conditional-updateMany below (matches zero rows either way, same
 * /not eligible|already/ message) rather than special-cased here.
 *
 * Throws an error matching /not eligible|already/ on any ineligible or lost-race state, or
 * /cannot mark your own report paid/ on the self-dealing case above.
 */
export async function setReportPaid(
  actorId: string,
  reportId: string,
  paid: boolean
): Promise<{ paidAt: Date | null }> {
  return db.$transaction(async (tx) => {
    const existing = await tx.expenseReport.findUnique({ where: { id: reportId }, select: { ownerId: true } });
    if (existing && existing.ownerId === actorId) {
      throw new Error("cannot mark your own report paid");
    }

    if (paid) {
      const flipped = await tx.expenseReport.updateMany({
        where: { id: reportId, status: ReportStatus.APPROVED, sageExportedAt: { not: null }, paidAt: null },
        data: { paidAt: new Date(), paidById: actorId },
      });
      if (flipped.count !== 1) {
        throw new Error("report not eligible to be marked paid (must be an exported, approved report that isn't already paid)");
      }
      await tx.auditLog.create({
        data: {
          actorId,
          action: "report.paid",
          targetType: "ExpenseReport",
          targetId: reportId,
          detail: { reportId },
        },
      });
    } else {
      const flipped = await tx.expenseReport.updateMany({
        where: { id: reportId, paidAt: { not: null } },
        data: { paidAt: null, paidById: null },
      });
      if (flipped.count !== 1) {
        throw new Error("report not eligible to be unmarked paid: it is not already marked paid");
      }
      await tx.auditLog.create({
        data: {
          actorId,
          action: "report.unpaid",
          targetType: "ExpenseReport",
          targetId: reportId,
          detail: { reportId },
        },
      });
    }

    const report = await tx.expenseReport.findUniqueOrThrow({ where: { id: reportId } });
    return { paidAt: report.paidAt };
  });
}
