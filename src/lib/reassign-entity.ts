import { Role } from "@prisma/client";
import { db } from "@/lib/db";

/**
 * Reassigns the Sage LOCATION_ID dimension (Entity) on a single receipt. Unlike
 * recategorizeReceipt (src/lib/recategorize.ts), which this mirrors structurally, entity is
 * a finance-only dimension: no approver exception, and it applies at ANY receipt/report
 * status (including unfiled — reportId null) rather than only APPROVED reports. See Plan 13
 * Task 2's Global Constraints for the binding contract this implements.
 *
 * Everything happens inside one `$transaction`, same shape as recategorizeReceipt:
 *  - load the receipt (+ its current entity + parent report, if any) — missing it throws
 *    /not found/, mapped to 404 (existence-hiding) by the route.
 *  - the receipt's own owner is always rejected first, before any role check — same
 *    no-self-service precedent as recategorizeReceipt's no-self-recategorization rule. This
 *    must come before the FINANCE/ADMIN check: a FINANCE user who owns the receipt would
 *    otherwise slip through on role alone.
 *  - authorize: actor is FINANCE or ADMIN. No approver fallback — reassigning the Sage
 *    location is a finance/admin action, not something a manager approves their way into.
 *    Anyone else gets the same /not allowed/ 404-shaped error so an unauthorized caller
 *    can't distinguish "wrong receipt id" from "exists, but not yours to touch".
 *  - the target entity must exist and be `active: true` (/invalid entity/) — an inactive
 *    (retired) entity can't be assigned going forward.
 *  - a same-entity request is a no-op guard (/already/), checked after the existence/active
 *    check, same ordering precedent as recategorizeReceipt's category check.
 *  - the actual write is a conditional `updateMany` keyed on the receipt's *current*
 *    entityId, so a concurrent reassignment can't silently double-apply — `count !== 1`
 *    means we lost a race: /locked/ (mapped to 409 by the route).
 *
 * Every successful call is audited as `receipt.reassign_entity` with exactly
 * {fromEntityId, fromEntityName, toEntityId, toEntityName, postExport} — from/to by name (not
 * just id, so the audit log reads without a join) and whether the receipt's parent report had
 * already been exported to Sage at the time of the change (false for an unfiled receipt,
 * which has no parent report to have been exported).
 */
export async function reassignReceiptEntity(
  actorId: string,
  receiptId: string,
  toEntityId: string
): Promise<{ postExport: boolean; toEntityName: string }> {
  return db.$transaction(async (tx) => {
    const receipt = await tx.receipt.findUnique({
      where: { id: receiptId },
      include: { report: true, entity: true },
    });
    if (!receipt) {
      throw new Error("not found: receipt not found");
    }

    if (receipt.ownerId === actorId) {
      throw new Error("not allowed: you may not reassign this receipt's entity");
    }

    const actor = await tx.user.findUnique({ where: { id: actorId } });
    if (!actor) {
      throw new Error("not allowed: you may not reassign this receipt's entity");
    }

    const isFinanceOrAdmin = actor.role === Role.FINANCE || actor.role === Role.ADMIN;
    if (!isFinanceOrAdmin) {
      throw new Error("not allowed: you may not reassign this receipt's entity");
    }

    const targetEntity = await tx.entity.findUnique({ where: { id: toEntityId } });
    if (!targetEntity || !targetEntity.active) {
      throw new Error("invalid entity: target entity does not exist or is inactive");
    }
    if (targetEntity.id === receipt.entityId) {
      throw new Error("this receipt is already assigned to that entity");
    }

    // Conditional on entityId = the value we just read, so a concurrent reassignment of the
    // same receipt can't both land: the loser's updateMany matches zero rows.
    const changed = await tx.receipt.updateMany({
      where: { id: receiptId, entityId: receipt.entityId },
      data: { entityId: targetEntity.id },
    });
    if (changed.count !== 1) {
      throw new Error("locked: this receipt was reassigned by another update — reload and try again");
    }

    const postExport = receipt.report?.sageExportedAt != null;

    await tx.auditLog.create({
      data: {
        actorId,
        action: "receipt.reassign_entity",
        targetType: "Receipt",
        targetId: receiptId,
        detail: {
          fromEntityId: receipt.entityId,
          fromEntityName: receipt.entity.name,
          toEntityId: targetEntity.id,
          toEntityName: targetEntity.name,
          postExport,
        },
      },
    });

    return { postExport, toEntityName: targetEntity.name };
  });
}
