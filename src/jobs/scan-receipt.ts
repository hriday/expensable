import { Prisma, ReceiptSource, ScanStatus } from "@prisma/client";
import { registerProcessor } from "./registry";
import { QUEUE_SCAN, enqueueFetchFxRate, enqueueSendNotification } from "@/lib/queue";
import { db } from "@/lib/db";
import { scanReceiptFile } from "@/lib/scan/scanner";
import { Extraction } from "@/lib/scan/schema";
import { isReclaimable, isCanadian, inferTaxesFromJurisdiction, taxSanityWarnings, TaxTypeString } from "@/lib/tax";

async function qcRegistered(): Promise<boolean> {
  const s = await db.appSetting.findUnique({ where: { key: "qcRegistered" } });
  return s?.value === "true";
}

// A line item whose description is just "Tip"/"Tips" (any case) — the model was told never
// to extract the tip this way (see prompt.ts), but this is a defensive belt: if it still
// does, treat that line as the tip, not a purchased good/service.
const TIP_LINE_RE = /^\s*tips?\s*$/i;
// A line item whose description starts with "Sub[-]total" — never a legitimate purchased
// good; a fabricated placeholder for an unitemized receipt's subtotal (see the awsthai
// baseline in Plan 15's docs). Defensive belt on top of the prompt's own rule.
const SUBTOTAL_LINE_RE = /^\s*sub\s*-?\s*total/i;

/**
 * Defensive normalization (Plan 15 Task 2) applied to every extraction before persistence,
 * on top of the prompt's own rules — the model doesn't always follow them:
 *  - a tip-like line item ("Tip"/"Tips") is never kept as a lineItem. If `tip` is already
 *    set, the duplicate line item is simply dropped. If `tip` is null, that line item's
 *    amount is moved into `tip` instead (first match wins if, implausibly, more than one).
 *  - a fabricated "Subtotal..." placeholder line item is dropped outright, regardless of
 *    amount — it's never a real purchased good/service.
 */
export function normalizeExtraction(ex: Extraction): Extraction {
  const tipLines = ex.lineItems.filter((li) => TIP_LINE_RE.test(li.description));
  const tip = ex.tip ?? (tipLines.length > 0 ? tipLines[0].amount : null);
  const lineItems = ex.lineItems.filter(
    (li) => !TIP_LINE_RE.test(li.description) && !SUBTOTAL_LINE_RE.test(li.description)
  );
  return { ...ex, tip, lineItems };
}

export async function processScanJob(
  receiptId: string,
  scan: typeof scanReceiptFile = scanReceiptFile,
  attemptInfo: { attemptsMade: number; attempts: number } = { attemptsMade: 0, attempts: 1 }
): Promise<void> {
  const receipt = await db.receipt.findUniqueOrThrow({ where: { id: receiptId } });
  if (receipt.scanStatus === ScanStatus.SCANNED) {
    // A BullMQ retry (or a duplicate job) must never overwrite a completed manual entry or an
    // earlier successful scan.
    console.log(`scan-receipt: skipping ${receiptId}, already SCANNED`);
    return;
  }
  const categories = await db.category.findMany({ where: { active: true } });
  let ex: Awaited<ReturnType<typeof scanReceiptFile>>;
  try {
    ex = normalizeExtraction(await scan(receipt.imagePath, categories));
    const category = ex.suggestedCategoryName
      ? categories.find((c) => c.name.toLowerCase() === ex.suggestedCategoryName!.toLowerCase())
      : undefined;
    const qcReg = await qcRegistered();

    // Plan 16 Task 4 (user request: "when the amount is X and there is no tax info, infer it
    // from location"): only when the model extracted NO taxes at all, the jurisdiction is
    // Canadian (US/VAT rates aren't derivable from a country/state code), and there's a real,
    // positive total to back-compute from - a null total (Plan 16 Task 1: a partially-
    // readable receipt) has no basis to infer from and never triggers this. Deliberately
    // computed BEFORE taxSanityWarnings below (not after) so the "expected <TYPE> for <prov>
    // but none was extracted" warning never fires for a receipt that just got inference - the
    // inferred rows exist by the time warnings are computed, and are consistent with
    // taxSanityWarnings' own expected-amount math by construction (same rate table, same
    // tip-aware subtotal formula), so they also can't trip the "differs from expected" check.
    const shouldInferTaxes = ex.taxes.length === 0 && isCanadian(ex.jurisdiction) && ex.total != null && ex.total > 0;
    const inferredTaxes = shouldInferTaxes
      ? inferTaxesFromJurisdiction({ jurisdiction: ex.jurisdiction, total: ex.total!, tip: ex.tip })
      : [];

    const taxRows: Array<{ type: TaxTypeString; amount: number; rate: number | null; registrationNumber: string | null; inferred: boolean }> =
      inferredTaxes.length > 0
        ? inferredTaxes.map((t) => ({ type: t.type, amount: t.amount, rate: t.rate, registrationNumber: null, inferred: true }))
        : ex.taxes.map((t) => ({
            type: t.type as TaxTypeString,
            amount: t.amount,
            rate: t.rate,
            registrationNumber: t.registrationNumber,
            inferred: false,
          }));

    const warnings = taxSanityWarnings({
      jurisdiction: ex.jurisdiction,
      total: ex.total,
      tip: ex.tip,
      taxes: taxRows.map((t) => ({ type: t.type, amount: t.amount })),
    });

    await db.$transaction([
      db.receiptLineItem.deleteMany({ where: { receiptId } }),
      db.receiptTax.deleteMany({ where: { receiptId } }),
      db.receipt.update({
        where: { id: receiptId },
        data: {
          scanStatus: ScanStatus.SCANNED,
          scanError: null,
          merchant: ex.merchant,
          merchantNormalized: ex.merchantNormalized,
          purchaseDate: ex.purchaseDate ? new Date(`${ex.purchaseDate}T00:00:00Z`) : null,
          jurisdiction: ex.jurisdiction,
          currency: ex.currency,
          // Plan 16 Task 1 fix round 1: total is now nullable at the extraction layer (a
          // partially-readable receipt can have a real merchant/line items but no
          // determinable total) — Receipt.total was already a nullable column.
          total: ex.total != null ? ex.total.toFixed(2) : null,
          tip: ex.tip != null ? ex.tip.toFixed(2) : null,
          rawExtraction: ex as unknown as Prisma.InputJsonValue,
          suggestedCategoryId: category?.id ?? null,
          categoryId: category?.id ?? null,
          taxWarnings: warnings.length ? warnings : Prisma.JsonNull,
          // No total -> no CAD-equivalent to compute either way, regardless of currency.
          homeAmount: ex.currency === "CAD" && ex.total != null ? ex.total.toFixed(2) : null,
          lineItems: { create: ex.lineItems.map((li) => ({ description: li.description, quantity: String(li.quantity), amount: li.amount.toFixed(2) })) },
          taxes: {
            // Plan 16 Task 4: taxRows is either the extracted taxes (inferred: false, as
            // before) or, when shouldInferTaxes fired, the back-computed rows instead - never
            // both, since inference only ever runs when ex.taxes was empty. Reclaimability
            // uses the exact same isReclaimable(type, jurisdiction, qcReg) call for both -
            // an inferred GST/HST row is just as reclaimable as a receipt-printed one; only
            // the `inferred` flag itself distinguishes "estimated" from "printed" downstream.
            create: taxRows.map((t) => ({
              type: t.type,
              amount: t.amount.toFixed(2),
              homeAmount: ex.currency === "CAD" ? t.amount.toFixed(2) : null,
              rate: t.rate != null ? String(t.rate) : null,
              registrationNumber: t.registrationNumber,
              reclaimable: ex.jurisdiction ? isReclaimable(t.type, ex.jurisdiction, qcReg) : false,
              inferred: t.inferred,
            })),
          },
        },
      }),
    ]);
  } catch (err) {
    // Persist FAILED on every attempt; a later successful retry flips it back to SCANNED.
    await db.receipt.update({
      where: { id: receiptId },
      data: { scanStatus: ScanStatus.FAILED, scanError: err instanceof Error ? err.message : "scan failed" },
    });
    // Only notify on the terminal attempt: a transient failure that BullMQ will retry
    // must not fire the "couldn't read it" notification moments before a later retry
    // succeeds and fires "got it".
    const isFinalAttempt = attemptInfo.attemptsMade + 1 >= attemptInfo.attempts;
    if (isFinalAttempt && (receipt.source === ReceiptSource.SMS || receipt.source === ReceiptSource.EMAIL)) {
      // Best-effort: don't let a notification-enqueue failure mask the original scan error.
      try {
        await enqueueSendNotification(receiptId);
      } catch (notifyErr) {
        console.error(`scan-receipt: failed to enqueue FAILED notification for ${receiptId}:`, notifyErr);
      }
    }
    throw err; // let BullMQ count the attempt; a later successful retry flips FAILED back to SCANNED
  }

  // Success path: these are best-effort side effects of an already-committed SCANNED
  // receipt. Deliberately kept OUT of the try/catch above (and each isolated in its own
  // catch) so a Redis hiccup here can never flip a just-committed SCANNED receipt to
  // FAILED, and can never trigger the FAILED-path notification above for a scan that
  // actually succeeded.
  if (ex.currency !== "CAD") {
    try {
      await enqueueFetchFxRate(receiptId);
    } catch (err) {
      console.error(`scan-receipt: failed to enqueue FX fetch for ${receiptId}:`, err);
    }
  }
  if (receipt.source === ReceiptSource.SMS || receipt.source === ReceiptSource.EMAIL) {
    try {
      await enqueueSendNotification(receiptId);
    } catch (err) {
      console.error(`scan-receipt: failed to enqueue success notification for ${receiptId}:`, err);
    }
  }
}

registerProcessor(QUEUE_SCAN, async (job) => {
  if (!("receiptId" in job.data)) throw new Error("scan-receipt: unexpected job payload");
  await processScanJob(job.data.receiptId, scanReceiptFile, {
    attemptsMade: job.attemptsMade ?? 0,
    attempts: job.opts?.attempts ?? 1,
  });
});
