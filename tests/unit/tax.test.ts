import { describe, it, expect } from "vitest";
import { expectedTaxes, isReclaimable, taxSanityWarnings, inferTaxesFromJurisdiction } from "@/lib/tax";

describe("expectedTaxes", () => {
  it("knows HST provinces", () => {
    expect(expectedTaxes("ON")).toEqual([{ type: "HST", rate: 0.13 }]);
    expect(expectedTaxes("NS")).toEqual([{ type: "HST", rate: 0.14 }]);
    expect(expectedTaxes("NB")).toEqual([{ type: "HST", rate: 0.15 }]);
    expect(expectedTaxes("NL")).toEqual([{ type: "HST", rate: 0.15 }]);
    expect(expectedTaxes("PE")).toEqual([{ type: "HST", rate: 0.15 }]);
  });
  it("knows GST+PST and GST+QST provinces", () => {
    expect(expectedTaxes("BC")).toEqual([{ type: "GST", rate: 0.05 }, { type: "PST", rate: 0.07 }]);
    expect(expectedTaxes("SK")).toEqual([{ type: "GST", rate: 0.05 }, { type: "PST", rate: 0.06 }]);
    expect(expectedTaxes("MB")).toEqual([{ type: "GST", rate: 0.05 }, { type: "PST", rate: 0.07 }]);
    expect(expectedTaxes("QC")).toEqual([{ type: "GST", rate: 0.05 }, { type: "QST", rate: 0.09975 }]);
    expect(expectedTaxes("AB")).toEqual([{ type: "GST", rate: 0.05 }]);
  });
  it("knows territories return GST only", () => {
    expect(expectedTaxes("YT")).toEqual([{ type: "GST", rate: 0.05 }]);
  });
  it("returns empty for foreign jurisdictions", () => {
    expect(expectedTaxes("US")).toEqual([]);
    expect(expectedTaxes("DE")).toEqual([]);
  });
});

describe("isReclaimable", () => {
  it("GST/HST are ITCs; PST never; QST only when QC-registered", () => {
    expect(isReclaimable("GST", "AB", false)).toBe(true);
    expect(isReclaimable("HST", "ON", false)).toBe(true);
    expect(isReclaimable("PST", "BC", false)).toBe(false);
    expect(isReclaimable("QST", "QC", false)).toBe(false);
    expect(isReclaimable("QST", "QC", true)).toBe(true);
    expect(isReclaimable("US_SALES_TAX", "US", false)).toBe(false);
    expect(isReclaimable("VAT", "DE", false)).toBe(false);
  });
});

describe("taxSanityWarnings", () => {
  it("accepts tax within tolerance of the expected rate", () => {
    // ON receipt: 100.00 subtotal → 13.00 HST on a 113.00 total
    expect(taxSanityWarnings({ jurisdiction: "ON", total: 113.0, taxes: [{ type: "HST", amount: 13.0 }] })).toEqual([]);
  });
  it("flags a rate mismatch and unexpected tax types", () => {
    const w1 = taxSanityWarnings({ jurisdiction: "ON", total: 113.0, taxes: [{ type: "HST", amount: 20.0 }] });
    expect(w1.join(" ")).toMatch(/HST/);
    const w2 = taxSanityWarnings({ jurisdiction: "ON", total: 105.0, taxes: [{ type: "PST", amount: 5.0 }] });
    expect(w2.join(" ")).toMatch(/PST/);
  });
  it("stays quiet when jurisdiction is unknown", () => {
    expect(taxSanityWarnings({ jurisdiction: null, total: 10, taxes: [] })).toEqual([]);
  });
  it("stays quiet for foreign jurisdictions even with tax data", () => {
    expect(taxSanityWarnings({ jurisdiction: "US", total: 108, taxes: [{ type: "US_SALES_TAX", amount: 8 }] })).toEqual([]);
  });
  // Plan 16 Task 1 fix round 1: a partially-readable receipt can have a real Canadian
  // jurisdiction and tax lines but no determinable total (scan/schema.ts's total is now
  // nullable) — there's no tax-implied subtotal to check without one, so this stays quiet
  // instead of every caller having to null-guard before calling in.
  it("stays quiet when total is null, even for a Canadian jurisdiction with tax data", () => {
    expect(taxSanityWarnings({ jurisdiction: "ON", total: null, taxes: [{ type: "HST", amount: 13.0 }] })).toEqual([]);
  });

  // Plan 15 Task 2 (a): the Earls fixture — tip must be subtracted from the total before
  // the tax-implied subtotal is computed, or a tipped meal always false-flags its GST/HST.
  // Live baseline: .superpowers/sdd/2026-08-07-15-receipt-delete-tip/baseline-stampede.json
  // (AB, total 125.68, tip 20.94, GST 4.99 -> pre-Plan-15 warned "expected ~5.98").
  it("(a) subtracts tip from the total before computing the implied subtotal — Earls fixture is warning-free with tip, but false-flags without it", () => {
    const withTip = taxSanityWarnings({
      jurisdiction: "AB",
      total: 125.68,
      tip: 20.94,
      taxes: [{ type: "GST", amount: 4.99 }],
    });
    expect(withTip).toEqual([]);

    // Regression pin: omitting tip reproduces the old false positive exactly (same warning
    // text captured in the live baseline evidence above).
    const withoutTip = taxSanityWarnings({
      jurisdiction: "AB",
      total: 125.68,
      taxes: [{ type: "GST", amount: 4.99 }],
    });
    expect(withoutTip).toHaveLength(1);
    expect(withoutTip[0]).toMatch(/GST of 4\.99 differs from the expected ~5\.98/);
  });

  it("treats tip: null the same as tip omitted (no special-casing needed by older callers)", () => {
    const explicitNull = taxSanityWarnings({ jurisdiction: "AB", total: 125.68, tip: null, taxes: [{ type: "GST", amount: 4.99 }] });
    const omitted = taxSanityWarnings({ jurisdiction: "AB", total: 125.68, taxes: [{ type: "GST", amount: 4.99 }] });
    expect(explicitNull).toEqual(omitted);
  });
});

// Plan 16 Task 4 (user request: "when the amount is X and there is no tax info, infer it
// from location. If the amount is $10.00 and the tax there is 5%, the actual amount +5% =
// $10." — i.e. total is tax-inclusive, back-compute).
describe("inferTaxesFromJurisdiction", () => {
  // (a) the pinned example from the user's own request.
  it("(a) AB, total 10.00, no tip -> GST 0.48 (10/1.05×0.05, subtotal 9.52)", () => {
    const out = inferTaxesFromJurisdiction({ jurisdiction: "AB", total: 10.0 });
    expect(out).toEqual([{ type: "GST", amount: 0.48, rate: 0.05 }]);
  });

  it("(b) BC, total 112.00, no tip -> GST 5.00 + PST 7.00 on an exact 100.00 subtotal", () => {
    const out = inferTaxesFromJurisdiction({ jurisdiction: "BC", total: 112.0 });
    expect(out).toEqual([
      { type: "GST", amount: 5.0, rate: 0.05 },
      { type: "PST", amount: 7.0, rate: 0.07 },
    ]);
  });

  it("(c) tipped: AB, total 105.00, tip 20.94 -> GST 4.00 (tip subtracted before back-computing)", () => {
    // subtotal = (105.00 - 20.94) / 1.05 = 84.06 / 1.05 = 80.0571428571... -> ×0.05 = 4.00285... -> round2 4.00
    const out = inferTaxesFromJurisdiction({ jurisdiction: "AB", total: 105.0, tip: 20.94 });
    expect(out).toEqual([{ type: "GST", amount: 4.0, rate: 0.05 }]);
  });

  it("(d) US/unknown jurisdiction -> no inference", () => {
    expect(inferTaxesFromJurisdiction({ jurisdiction: "US", total: 108 })).toEqual([]);
    expect(inferTaxesFromJurisdiction({ jurisdiction: null, total: 108 })).toEqual([]);
  });

  it("HST province: ON, total 113.00 -> HST 13.00", () => {
    expect(inferTaxesFromJurisdiction({ jurisdiction: "ON", total: 113.0 })).toEqual([{ type: "HST", amount: 13.0, rate: 0.13 }]);
  });

  it("QC: GST + QST back-computed from the combined rate", () => {
    // combinedRate = 0.05 + 0.09975 = 0.14975; subtotal = 114.975 / 1.14975 = 100.00 exact
    const out = inferTaxesFromJurisdiction({ jurisdiction: "QC", total: 114.975 });
    expect(out).toEqual([
      { type: "GST", amount: 5.0, rate: 0.05 },
      { type: "QST", amount: 9.98, rate: 0.09975 },
    ]);
  });

  it("tip: null behaves the same as tip omitted", () => {
    const explicitNull = inferTaxesFromJurisdiction({ jurisdiction: "AB", total: 10.0, tip: null });
    const omitted = inferTaxesFromJurisdiction({ jurisdiction: "AB", total: 10.0 });
    expect(explicitNull).toEqual(omitted);
  });
});
