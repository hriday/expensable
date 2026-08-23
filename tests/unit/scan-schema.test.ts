import { describe, it, expect } from "vitest";
import { extractionSchema } from "@/lib/scan/schema";
import { buildScanPrompt } from "@/lib/scan/prompt";

const valid = {
  merchant: "AIR CANADA #0123 YYC",
  merchantNormalized: "Air Canada",
  purchaseDate: "2026-07-12",
  jurisdiction: "AB",
  currency: "CAD",
  total: 542.31,
  tip: null,
  lineItems: [{ description: "Flight YYC-YYZ", quantity: 1, amount: 516.48 }],
  taxes: [{ type: "GST", amount: 25.83, rate: 0.05, registrationNumber: "R123456789" }],
  suggestedCategoryName: "Travel",
  notes: null,
};

describe("extractionSchema", () => {
  it("accepts a complete extraction", () => {
    expect(extractionSchema.parse(valid).merchantNormalized).toBe("Air Canada");
  });
  it("rejects a bad currency code and bad date", () => {
    expect(() => extractionSchema.parse({ ...valid, currency: "dollars" })).toThrow();
    expect(() => extractionSchema.parse({ ...valid, purchaseDate: "12/07/2026" })).toThrow();
  });
  it("allows unknown fields to be null", () => {
    const r = extractionSchema.parse({ ...valid, purchaseDate: null, jurisdiction: null, suggestedCategoryName: null });
    expect(r.purchaseDate).toBeNull();
  });
  it("accepts a non-null tip and rejects a missing tip key (required-but-nullable, never optional-away)", () => {
    const r = extractionSchema.parse({ ...valid, tip: 20.94 });
    expect(r.tip).toBe(20.94);
    const { tip: _omit, ...withoutTip } = valid;
    void _omit;
    expect(() => extractionSchema.parse(withoutTip)).toThrow();
  });

  // Plan 16 Task 1: merchant/merchantNormalized became nullable so the model can honestly
  // report "unreadable" instead of being forced into a fabricated/empty string (the
  // 2026-08-10 crash-loop incident). An empty string is still rejected — only the null
  // branch relaxes the min(1) check.
  it("accepts a null merchant/merchantNormalized", () => {
    const r = extractionSchema.parse({ ...valid, merchant: null, merchantNormalized: null });
    expect(r.merchant).toBeNull();
    expect(r.merchantNormalized).toBeNull();
  });
  it("still rejects an empty-string merchant/merchantNormalized", () => {
    expect(() => extractionSchema.parse({ ...valid, merchant: "" })).toThrow();
    expect(() => extractionSchema.parse({ ...valid, merchantNormalized: "" })).toThrow();
  });
});

describe("buildScanPrompt", () => {
  it("embeds category names and descriptions", () => {
    const p = buildScanPrompt([{ name: "Meals", description: "Food and drink" }]);
    expect(p).toContain("Meals");
    expect(p).toContain("Food and drink");
    expect(p).toMatch(/GST|HST/);
  });
});
