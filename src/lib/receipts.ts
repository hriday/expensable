import fs from "node:fs/promises";
import { Prisma, Receipt, ReportStatus, ScanStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { isReclaimable, taxSanityWarnings, TaxTypeString } from "@/lib/tax";
import { toCad } from "@/lib/fx";
import { enqueueFetchFxRate } from "@/lib/queue";

export type ReceiptPatch = {
  merchant?: string;
  merchantNormalized?: string;
  purchaseDate?: string | null;
  jurisdiction?: string | null;
  currency?: string;
  total?: number;
  // Gratuity — same nullable-decimal shape as `total` (Plan 15 Task 2). Null clears it
  // ("no tip shown"), never a 0-fill; the route's zod layer keeps it non-negative.
  tip?: number | null;
  reason?: string;
  categoryId?: string | null;
  tripId?: string | null;
  lineItems?: Array<{ description: string; quantity: number; amount: number; categoryId?: string | null }>;
  taxes?: Array<{ type: TaxTypeString; amount: number; rate?: number | null; registrationNumber?: string | null }>;
  fxRate?: number;
  markScanned?: boolean;
};

export async function updateReceipt(actorId: string, receiptId: string, patch: ReceiptPatch): Promise<Receipt> {
  const updated = await db.$transaction(async (tx) => {
    const receipt = await tx.receipt.findUniqueOrThrow({
      where: { id: receiptId },
      include: { taxes: true, report: true },
    });
    if (receipt.ownerId !== actorId) throw new Error("not allowed: you do not own this receipt");
    if (receipt.report && receipt.report.status !== ReportStatus.DRAFT) {
      throw new Error("locked: this receipt belongs to a report that has been submitted");
    }
    if (patch.markScanned && receipt.scanStatus !== ScanStatus.FAILED) {
      throw new Error("markScanned is only valid for failed scans");
    }
    if (patch.fxRate !== undefined && !(patch.fxRate > 0)) throw new Error("invalid fx rate");

    const qcSetting = await tx.appSetting.findUnique({ where: { key: "qcRegistered" } });
    const qcReg = qcSetting?.value === "true";
    const jurisdiction = patch.jurisdiction !== undefined ? patch.jurisdiction : receipt.jurisdiction;
    const currency = patch.currency ?? receipt.currency;
    const total = patch.total !== undefined ? patch.total : receipt.total != null ? Number(receipt.total) : null;
    const tip = patch.tip !== undefined ? patch.tip : receipt.tip != null ? Number(receipt.tip) : null;

    const currencyChanged = patch.currency !== undefined;
    const totalChanged = patch.total !== undefined;
    const taxesChanged = patch.taxes !== undefined;
    const purchaseDateChanged = patch.purchaseDate !== undefined;

    if (patch.markScanned) {
      const effectiveMerchant = patch.merchant !== undefined ? patch.merchant : receipt.merchant;
      const effectivePurchaseDate = patch.purchaseDate !== undefined ? patch.purchaseDate : receipt.purchaseDate;
      const validMerchant = !!effectiveMerchant && effectiveMerchant.trim() !== "";
      const validTotal = total != null && total > 0;
      const validCurrency = !!currency && /^[A-Z]{3}$/.test(currency);
      const validDate = !!effectivePurchaseDate;
      if (!validMerchant || !validTotal || !validCurrency || !validDate) {
        throw new Error("manual entry requires merchant, a positive total, currency, and purchase date");
      }
    }

    // Centralize FX-derived state recomputation so homeAmount (on the receipt and every tax
    // row) can never go stale relative to currency/total/taxes/purchaseDate, regardless of
    // which subset of those fields this patch actually touches:
    //  - "cad": effective currency is CAD (including a currency change TO CAD) -> homeAmount
    //    always equals the (converted) amount 1:1, and fx fields are cleared.
    //  - "manualReapply": effective currency is foreign, a manual fx rate is already on file,
    //    and no *new* fxRate is part of this patch -> re-apply the stored rate whenever
    //    total/taxes/currency changed.
    //  - "autoNull": effective currency is foreign, fx is auto-managed, and no new fxRate is
    //    part of this patch -> null out derived amounts (pending fresh rates) whenever
    //    currency/purchaseDate/total/taxes changed.
    //  - "none": nothing FX-relevant changed; leave derived amounts untouched.
    type FxMode = "cad" | "manualReapply" | "autoNull" | "none";
    let fxMode: FxMode = "none";
    let manualRate: number | null = null;
    if (currency === "CAD") {
      fxMode = "cad";
    } else if (patch.fxRate === undefined && receipt.fxManual) {
      manualRate = receipt.fxRate != null ? Number(receipt.fxRate) : null;
      if (manualRate != null && (currencyChanged || totalChanged || taxesChanged)) fxMode = "manualReapply";
    } else if (patch.fxRate === undefined) {
      if (currencyChanged || purchaseDateChanged || totalChanged || taxesChanged) fxMode = "autoNull";
    }
    const taxHomeAmountFor = (amount: number): string | null => {
      if (fxMode === "cad") return amount.toFixed(2);
      if (fxMode === "manualReapply") return toCad(amount, manualRate!);
      return null;
    };

    const data: Prisma.ReceiptUpdateInput = {};
    if (patch.merchant !== undefined) data.merchant = patch.merchant;
    if (patch.merchantNormalized !== undefined) data.merchantNormalized = patch.merchantNormalized;
    if (patch.purchaseDate !== undefined) data.purchaseDate = patch.purchaseDate ? new Date(`${patch.purchaseDate}T00:00:00Z`) : null;
    if (patch.jurisdiction !== undefined) data.jurisdiction = patch.jurisdiction;
    if (patch.currency !== undefined) data.currency = patch.currency;
    if (patch.total !== undefined) data.total = patch.total.toFixed(2);
    if (patch.tip !== undefined) data.tip = patch.tip != null ? patch.tip.toFixed(2) : null;
    if (patch.reason !== undefined) data.reason = patch.reason;
    if (patch.categoryId !== undefined) data.category = patch.categoryId ? { connect: { id: patch.categoryId } } : { disconnect: true };
    if (patch.tripId) {
      // Plan 22: a receipt may only reference a trip owned by the RECEIPT's owner — not the
      // actor. updateReceipt is owner-only today (see the ownership check above), so actorId
      // and receipt.ownerId are always the same caller right now; comparing against the
      // receipt's owner rather than the actor is what keeps this guard correct if an
      // admin/finance edit path is ever added (it must not attach finance's own trip to an
      // employee's receipt).
      const trip = await tx.trip.findFirst({ where: { id: patch.tripId, ownerId: receipt.ownerId }, select: { id: true } });
      if (!trip) throw new Error("trip not found");
    }
    if (patch.tripId !== undefined) data.trip = patch.tripId ? { connect: { id: patch.tripId } } : { disconnect: true };
    if (patch.markScanned) { data.scanStatus = ScanStatus.SCANNED; data.scanError = null; }

    if (patch.lineItems) {
      await tx.receiptLineItem.deleteMany({ where: { receiptId } });
      data.lineItems = { create: patch.lineItems.map((li) => ({ description: li.description, quantity: String(li.quantity), amount: li.amount.toFixed(2), categoryId: li.categoryId ?? null })) };
    }

    let taxRows = receipt.taxes.map((t) => ({ type: t.type as TaxTypeString, amount: Number(t.amount) }));
    if (patch.taxes) {
      await tx.receiptTax.deleteMany({ where: { receiptId } });
      taxRows = patch.taxes.map((t) => ({ type: t.type, amount: t.amount }));
      data.taxes = {
        create: patch.taxes.map((t) => ({
          type: t.type,
          amount: t.amount.toFixed(2),
          homeAmount: taxHomeAmountFor(t.amount),
          rate: t.rate != null ? String(t.rate) : null,
          registrationNumber: t.registrationNumber ?? null,
          reclaimable: jurisdiction ? isReclaimable(t.type, jurisdiction, qcReg) : false,
        })),
      };
    }

    const taxContextChanged =
      patch.jurisdiction !== undefined || patch.total !== undefined || patch.tip !== undefined || patch.taxes !== undefined;
    if (taxContextChanged && total != null) {
      const warnings = taxSanityWarnings({ jurisdiction, total, tip, taxes: taxRows });
      data.taxWarnings = warnings.length ? warnings : Prisma.JsonNull;
    }

    if (fxMode === "cad") {
      data.homeAmount = total != null ? total.toFixed(2) : null;
      data.fxRate = null;
      data.fxProvider = null;
      data.fxRateDate = null;
      data.fxManual = false;
    } else if (fxMode === "manualReapply") {
      data.homeAmount = total != null ? toCad(total, manualRate!) : null;
    } else if (fxMode === "autoNull") {
      data.homeAmount = null;
    }

    let result = await tx.receipt.update({ where: { id: receiptId }, data });

    // Pre-existing tax rows not replaced by this patch still need their homeAmount recomputed
    // under the same fxMode (rows created above already got the right value via taxHomeAmountFor).
    if (!patch.taxes && fxMode !== "none") {
      for (const t of receipt.taxes) {
        await tx.receiptTax.update({ where: { id: t.id }, data: { homeAmount: taxHomeAmountFor(Number(t.amount)) } });
      }
    }

    if (patch.fxRate !== undefined) {
      if (currency === "CAD") throw new Error("fx override is only valid for foreign-currency receipts");
      const withTaxes = await tx.receipt.findUniqueOrThrow({ where: { id: receiptId }, include: { taxes: true } });
      result = await tx.receipt.update({
        where: { id: receiptId },
        data: {
          fxRate: patch.fxRate.toFixed(6), fxManual: true, fxProvider: "manual",
          homeAmount: withTaxes.total != null ? toCad(withTaxes.total, patch.fxRate) : null,
        },
      });
      for (const t of withTaxes.taxes) {
        await tx.receiptTax.update({ where: { id: t.id }, data: { homeAmount: toCad(t.amount, patch.fxRate) } });
      }
      await tx.auditLog.create({
        data: { actorId, action: "fx.manual_override", targetType: "Receipt", targetId: receiptId, detail: { oldRate: receipt.fxRate ? Number(receipt.fxRate) : null, newRate: patch.fxRate } },
      });
    }

    await tx.auditLog.create({
      data: { actorId, action: "receipt.edit", targetType: "Receipt", targetId: receiptId, detail: { changed: Object.keys(patch) } },
    });
    return result;
  });

  const fxInputsChanged =
    patch.currency !== undefined || patch.purchaseDate !== undefined || patch.total !== undefined || patch.taxes !== undefined;
  const finalCurrency = patch.currency ?? updated.currency;
  if (fxInputsChanged && finalCurrency && finalCurrency !== "CAD" && !updated.fxManual && patch.fxRate === undefined) {
    await enqueueFetchFxRate(receiptId);
  }
  return updated;
}

/**
 * Permanently deletes an UNFILED receipt the actor owns (Plan 15 Task 1). A receipt already
 * on a report — even the owner's own DRAFT — must be removed from the report first (the
 * existing "Remove" control in ReportDetail), so a report's totals never change out from
 * under it via this path; this only ever touches `reportId: null` rows.
 *
 * Inside one `$transaction` (mirrors deleteReport's audit-then-conditional-delete shape,
 * src/lib/reports.ts, Plan 14 Task 1):
 *  - load the receipt — missing it OR a different owner both throw the exact same "not
 *    found" message (mapped to 404 by the route), true existence-hiding, same precedent as
 *    deleteReport.
 *  - audit `receipt.delete` with `{merchant, source, scanStatus, imagePath}` BEFORE the
 *    delete — the audit row survives (AuditLog.targetId is a plain string, not an FK to
 *    Receipt), and the image path is recorded there even though the file itself is removed
 *    outside the transaction, below.
 *  - the actual delete is a conditional `deleteMany` keyed on id + ownerId + `reportId:
 *    null`, so a concurrent "file onto report" (setReportReceipts's add path) can't be
 *    silently deleted out from under it: whichever transaction commits first wins, and the
 *    loser's `count !== 1` throws /locked/, rolling back the whole transaction (audit
 *    included) — a losing delete never leaves a half-applied state, and a concurrent file
 *    always wins cleanly.
 *  - `ReceiptLineItem`/`ReceiptTax` rows cascade with the receipt (`onDelete: Cascade` in
 *    schema.prisma) — nothing to delete by hand here.
 *
 * The image file on disk is removed AFTER the transaction commits, best-effort: a failed
 * unlink (already gone, permissions, etc.) is logged and swallowed, never thrown — the DB
 * row is already gone by that point, and losing the request over a stray file would be
 * worse than leaving one orphaned on disk.
 */
export async function deleteReceipt(actorId: string, receiptId: string): Promise<void> {
  const imagePath = await db.$transaction(async (tx) => {
    const receipt = await tx.receipt.findUnique({ where: { id: receiptId } });
    if (!receipt || receipt.ownerId !== actorId) {
      throw new Error("not found: receipt not found");
    }

    await tx.auditLog.create({
      data: {
        actorId,
        action: "receipt.delete",
        targetType: "Receipt",
        targetId: receiptId,
        detail: {
          merchant: receipt.merchant,
          source: receipt.source,
          scanStatus: receipt.scanStatus,
          imagePath: receipt.imagePath,
        },
      },
    });

    const deleted = await tx.receipt.deleteMany({
      where: { id: receiptId, ownerId: actorId, reportId: null },
    });
    if (deleted.count !== 1) {
      throw new Error("locked: this receipt was just filed on a report — remove it there first");
    }

    return receipt.imagePath;
  });

  try {
    await fs.unlink(imagePath);
  } catch (err) {
    console.warn(`[receipts] failed to remove image file for deleted receipt ${receiptId} (${imagePath}):`, err);
  }
}
