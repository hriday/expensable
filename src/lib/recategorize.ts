import { ReportStatus, Role } from "@prisma/client";
import { db } from "@/lib/db";
import { resolveApprovers } from "@/lib/approvals";

/**
 * Changes the category on a receipt that belongs to an APPROVED expense report. Category
 * is the only mutable field here — this is a narrow "fix the coding, don't reopen the
 * report" tool for FINANCE/ADMIN or the report's resolved approver, used after a report
 * has already been decided (and possibly already exported to Sage).
 *
 * Everything happens inside one `$transaction`, mirroring decideReport/setReportPaid's
 * atomic conditional-updateMany pattern:
 *  - load the receipt (+ its report + current category) — missing either throws
 *    /not found/, which the route maps to a 404 (existence-hiding).
 *  - the report's own owner is always rejected first, before any role/approver check —
 *    same precedent as canDecide's no-self-approval rule (no self-approval ⇒ no
 *    self-recoding). This must come before the FINANCE/ADMIN check: an owner who happens to
 *    be FINANCE with no manager would otherwise slip through on role alone.
 *  - authorize: actor is FINANCE/ADMIN, or resolves as an approver for the report's owner
 *    via `resolveApprovers` (manager, or FINANCE fallback). Anyone else — including any
 *    other EMPLOYEE — gets the same /not allowed/ 404-shaped error so an unauthorized
 *    caller can't distinguish "wrong receipt id" from "receipt exists but you can't touch
 *    it".
 *  - the report must be APPROVED (/not eligible/) — recategorizing a DRAFT/SUBMITTED/
 *    REJECTED report's receipt isn't this tool's job.
 *  - the target category must exist and be `active: true` (/invalid category/) — legacy
 *    inactive categories can't be assigned going forward.
 *  - a same-category request is a no-op guard (/already/), checked after the
 *    existence/active check per the binding contract (an inactive target category loses to
 *    /invalid category/ even when it happens to already be the receipt's current category).
 *  - the actual write is a conditional `updateMany` keyed on the receipt's *current*
 *    categoryId, so a concurrent recategorize (or the receipt moving on under us) can't
 *    silently double-apply — `count !== 1` means we lost a race, distinct from the no-op
 *    guard above: /locked/ (mapped to 409 by the route, same as updateReceipt's locked-report
 *    precedent), not /already/, since this is "someone else changed it out from under you"
 *    rather than "you asked for what's already there".
 *
 * Every successful call is audited as `receipt.recategorize` with exactly
 * {fromCategoryId, fromCategoryName, toCategoryId, toCategoryName, postExport} — from/to by
 * name (not just id, so the audit log reads without a join) and whether the report had
 * already been exported to Sage at the time of the change. The caller (the PATCH route /
 * UI) uses that flag to warn that Sage still carries the old code and a reclass entry needs
 * to be posted there by hand.
 */
export async function recategorizeReceipt(
  actorId: string,
  receiptId: string,
  toCategoryId: string
): Promise<{ postExport: boolean; toCategoryName: string }> {
  return db.$transaction(async (tx) => {
    const receipt = await tx.receipt.findUnique({
      where: { id: receiptId },
      include: { report: true, category: true },
    });
    if (!receipt || !receipt.report) {
      throw new Error("not found: receipt not found");
    }
    const report = receipt.report;

    if (report.ownerId === actorId) {
      throw new Error("not allowed: you may not recategorize this receipt");
    }

    const actor = await tx.user.findUnique({ where: { id: actorId } });
    if (!actor) {
      throw new Error("not allowed: you may not recategorize this receipt");
    }

    const isFinanceOrAdmin = actor.role === Role.FINANCE || actor.role === Role.ADMIN;
    let authorized = isFinanceOrAdmin;
    if (!authorized) {
      const approvers = await resolveApprovers(report.ownerId, tx);
      authorized = approvers.some((approver) => approver.id === actorId);
    }
    if (!authorized) {
      throw new Error("not allowed: you may not recategorize this receipt");
    }

    if (report.status !== ReportStatus.APPROVED) {
      throw new Error("this report is not eligible for recategorization (must be APPROVED)");
    }

    const targetCategory = await tx.category.findUnique({ where: { id: toCategoryId } });
    if (!targetCategory || !targetCategory.active) {
      throw new Error("invalid category: target category does not exist or is inactive");
    }
    if (targetCategory.id === receipt.categoryId) {
      throw new Error("this receipt is already assigned to that category");
    }

    // Conditional on categoryId = the value we just read, so a concurrent recategorize of
    // the same receipt can't both land: the loser's updateMany matches zero rows.
    const changed = await tx.receipt.updateMany({
      where: { id: receiptId, categoryId: receipt.categoryId },
      data: { categoryId: targetCategory.id },
    });
    if (changed.count !== 1) {
      throw new Error("locked: this receipt was recategorized by another update — reload and try again");
    }

    const postExport = report.sageExportedAt != null;

    await tx.auditLog.create({
      data: {
        actorId,
        action: "receipt.recategorize",
        targetType: "Receipt",
        targetId: receiptId,
        detail: {
          fromCategoryId: receipt.categoryId,
          fromCategoryName: receipt.category?.name ?? null,
          toCategoryId: targetCategory.id,
          toCategoryName: targetCategory.name,
          postExport,
        },
      },
    });

    return { postExport, toCategoryName: targetCategory.name };
  });
}
