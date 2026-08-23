import { round2 } from "@/lib/finance";

export type TaxTypeString = "GST" | "HST" | "PST" | "QST" | "US_SALES_TAX" | "VAT" | "OTHER";

// Rates are point-in-time and may change by provincial legislation; update as rates change.
const HST: Record<string, number> = { ON: 0.13, NB: 0.15, NL: 0.15, NS: 0.14, PE: 0.15 }; // NS dropped to 14% effective 2025-04-01
const PST: Record<string, number> = { BC: 0.07, SK: 0.06, MB: 0.07 };
const GST_RATE = 0.05;
const QST_RATE = 0.09975;
const CA_PROVINCES = new Set(["ON", "BC", "QC", "AB", "SK", "MB", "NB", "NL", "NS", "PE", "YT", "NT", "NU"]);

export function isCanadian(jurisdiction: string | null | undefined): boolean {
  return !!jurisdiction && CA_PROVINCES.has(jurisdiction);
}

export function expectedTaxes(jurisdiction: string): Array<{ type: TaxTypeString; rate: number }> {
  if (!isCanadian(jurisdiction)) return [];
  if (jurisdiction in HST) return [{ type: "HST", rate: HST[jurisdiction] }];
  if (jurisdiction === "QC") return [{ type: "GST", rate: GST_RATE }, { type: "QST", rate: QST_RATE }];
  if (jurisdiction in PST) return [{ type: "GST", rate: GST_RATE }, { type: "PST", rate: PST[jurisdiction] }];
  return [{ type: "GST", rate: GST_RATE }]; // AB + territories
}

// Note: jurisdiction parameter is currently unused; reclaimability is determined by tax type and QC registration only.
// Kept in signature for future extensibility and to match the contract expected by Tasks 5 and 7.
export function isReclaimable(taxType: TaxTypeString, jurisdiction: string, qcRegistered: boolean): boolean {
  if (taxType === "GST" || taxType === "HST") return true;
  if (taxType === "QST") return qcRegistered;
  return false;
}

// Plan 16 Task 4 (user request: "when the amount is X and there is no tax info, infer it
// from location"): treats `total` as tax-(and-tip-)inclusive and back-computes each expected
// tax row from `expectedTaxes(jurisdiction)`'s rate table - the same table taxSanityWarnings
// already uses to compute its own expected amounts, so an inferred row is consistent with
// that check by construction (see the call site in scan-receipt.ts for why inference must
// run BEFORE taxSanityWarnings). Non-Canadian/unknown jurisdictions return [] - US/VAT rates
// aren't derivable from a two-letter jurisdiction code the way Canadian province/territory
// rates are. Caller is responsible for the "should we even try" gate (zero extracted taxes,
// Canadian jurisdiction, total > 0) - this function only does the math.
export function inferTaxesFromJurisdiction(input: {
  jurisdiction: string | null;
  total: number;
  tip?: number | null;
}): Array<{ type: TaxTypeString; amount: number; rate: number }> {
  if (!isCanadian(input.jurisdiction)) return [];
  const expected = expectedTaxes(input.jurisdiction!);
  const combinedRate = expected.reduce((s, e) => s + e.rate, 0);
  const subtotal = (input.total - (input.tip ?? 0)) / (1 + combinedRate);
  // Accepted trade-off: each component rounds independently, so on two-tax jurisdictions
  // (BC/SK/MB GST+PST, QC GST+QST) `total − Σ round2(component)` can differ from
  // round2(subtotal) by exactly 1¢ for ~a quarter of cent values. Real POS receipts round
  // per tax line the same way; reconciling the cent into one component would misstate that
  // component's amount against its printed rate.
  return expected.map((e) => ({ type: e.type, amount: round2(subtotal * e.rate), rate: e.rate }));
}

// Tolerance: extracted amount must be within 15% of the expected amount (or 25 cents,
// whichever is larger) computed from the pre-tax subtotal implied by the total.
//
// `tip` (Plan 15 Task 2): `total` is tax-AND-tip-inclusive, so the tax-implied subtotal must
// subtract the tip before dividing out the combined rate — otherwise a tipped receipt's
// (tip-inflated) total makes every printed tax amount look too low, a false positive on
// every tipped meal. Omitted/undefined behaves exactly like `tip: null` (0 subtracted) —
// existing callers that don't know about tips yet keep their current behavior unchanged.
//
// `total: null` (Plan 16 Task 1 fix round 1): a partially-readable receipt can have a real
// merchant/line items but no determinable total (scan/schema.ts's total is now nullable so
// the model isn't forced to hallucinate one). There's no tax-implied subtotal to check
// without a total, so this returns [] immediately — the same "nothing to say" result as an
// unknown/foreign jurisdiction — rather than making every call site null-guard separately.
export function taxSanityWarnings(input: {
  jurisdiction: string | null;
  total: number | null;
  tip?: number | null;
  taxes: Array<{ type: TaxTypeString; amount: number }>;
}): string[] {
  const warnings: string[] = [];
  if (!input.jurisdiction || !isCanadian(input.jurisdiction) || input.total == null) return warnings;
  const expected = expectedTaxes(input.jurisdiction);
  const combinedRate = expected.reduce((s, e) => s + e.rate, 0);
  const subtotal = (input.total - (input.tip ?? 0)) / (1 + combinedRate);

  for (const tax of input.taxes) {
    const exp = expected.find((e) => e.type === tax.type);
    if (!exp) {
      warnings.push(`${tax.type} is not an expected tax type in ${input.jurisdiction}`);
      continue;
    }
    const expectedAmount = subtotal * exp.rate;
    const tolerance = Math.max(expectedAmount * 0.15, 0.25);
    if (Math.abs(tax.amount - expectedAmount) > tolerance) {
      warnings.push(
        `${tax.type} of ${tax.amount.toFixed(2)} differs from the expected ~${expectedAmount.toFixed(2)} (${(exp.rate * 100).toFixed(3)}% in ${input.jurisdiction})`
      );
    }
  }
  for (const exp of expected) {
    if (!input.taxes.some((t) => t.type === exp.type)) {
      warnings.push(`expected ${exp.type} for ${input.jurisdiction} but none was extracted`);
    }
  }
  return warnings;
}
