import { describe, it, expect } from "vitest";
import { sageIntacctAdapter } from "@/lib/export/adapters/sage-intacct";

// Spec E Task 5: db-free coverage of sageIntacctAdapter's static shape (id/label/configSchema)
// and validateConfig — the bill-no-template/tax-detail-name validation re-homed here from
// src/lib/settings.ts's setSettingTx (removed there by Spec E Task 3; see that commit's diff
// for the original rule set this reproduces). build()'s db-backed behavior (byte-identical to
// buildSageExport) is covered separately in tests/db/sage-adapter-golden.test.ts, which needs
// a real database.

describe("sageIntacctAdapter", () => {
  it("carries the sage-intacct id/label and the five declared config fields", () => {
    expect(sageIntacctAdapter.id).toBe("sage-intacct");
    expect(sageIntacctAdapter.label).toBe("Sage Intacct");
    const keys = sageIntacctAdapter.configSchema.map((f) => f.key);
    expect(keys).toEqual(["billNoTemplate", "taxDetailTaxable", "taxDetailExempt", "locationId", "deptId"]);
  });
});

describe("sageIntacctAdapter.validateConfig", () => {
  it("accepts undefined/null (every field is optional / defaults apply)", () => {
    expect(() => sageIntacctAdapter.validateConfig(undefined)).not.toThrow();
    expect(() => sageIntacctAdapter.validateConfig(null)).not.toThrow();
  });

  it("accepts an empty object", () => {
    expect(() => sageIntacctAdapter.validateConfig({})).not.toThrow();
  });

  it("rejects a non-object config", () => {
    expect(() => sageIntacctAdapter.validateConfig("nope")).toThrow(/must be an object/);
    expect(() => sageIntacctAdapter.validateConfig(["a", "b"])).toThrow(/must be an object/);
    expect(() => sageIntacctAdapter.validateConfig(42)).toThrow(/must be an object/);
  });

  // ---- billNoTemplate ----------------------------------------------------------------
  it("accepts a valid billNoTemplate and trims it in place", () => {
    const config: Record<string, unknown> = { billNoTemplate: "  {YYYYMMDD}-{SEQ}-EXP  " };
    expect(() => sageIntacctAdapter.validateConfig(config)).not.toThrow();
    expect(config.billNoTemplate).toBe("{YYYYMMDD}-{SEQ}-EXP");
  });

  it("rejects an empty (or whitespace-only) billNoTemplate with /template/", () => {
    expect(() => sageIntacctAdapter.validateConfig({ billNoTemplate: "" })).toThrow(/template/);
    expect(() => sageIntacctAdapter.validateConfig({ billNoTemplate: "   " })).toThrow(/template/);
  });

  it("rejects a billNoTemplate missing {SEQ} with /template/", () => {
    expect(() => sageIntacctAdapter.validateConfig({ billNoTemplate: "{YYYYMMDD}-EXP" })).toThrow(
      /template must contain \{SEQ\}/
    );
  });

  it("rejects a billNoTemplate with an unknown token", () => {
    expect(() => sageIntacctAdapter.validateConfig({ billNoTemplate: "{SEQ}-{BOGUS}" })).toThrow(
      /unknown template token/
    );
  });

  it("rejects illegal literal characters outside the tokens", () => {
    expect(() => sageIntacctAdapter.validateConfig({ billNoTemplate: "{SEQ}#{YYYYMMDD}" })).toThrow(
      /may only contain letters, numbers, spaces/
    );
  });

  it("rejects a template that renders longer than 40 chars", () => {
    const longLiteral = "X".repeat(40);
    expect(() => sageIntacctAdapter.validateConfig({ billNoTemplate: `{SEQ}${longLiteral}` })).toThrow(
      /rendered template is too long/
    );
  });

  it("rejects a non-string billNoTemplate", () => {
    expect(() => sageIntacctAdapter.validateConfig({ billNoTemplate: 123 })).toThrow(
      /billNoTemplate: must be a string/
    );
  });

  // ---- taxDetailTaxable / taxDetailExempt --------------------------------------------
  it("accepts non-empty tax detail names and trims them in place", () => {
    const config: Record<string, unknown> = { taxDetailTaxable: "  GST Taxable  ", taxDetailExempt: " GST Exempt " };
    expect(() => sageIntacctAdapter.validateConfig(config)).not.toThrow();
    expect(config.taxDetailTaxable).toBe("GST Taxable");
    expect(config.taxDetailExempt).toBe("GST Exempt");
  });

  it("rejects an empty/whitespace-only taxDetailTaxable", () => {
    expect(() => sageIntacctAdapter.validateConfig({ taxDetailTaxable: "" })).toThrow(
      /taxDetailTaxable: must be a non-empty string/
    );
    expect(() => sageIntacctAdapter.validateConfig({ taxDetailTaxable: "   " })).toThrow(
      /taxDetailTaxable: must be a non-empty string/
    );
  });

  it("rejects an empty taxDetailExempt", () => {
    expect(() => sageIntacctAdapter.validateConfig({ taxDetailExempt: "" })).toThrow(
      /taxDetailExempt: must be a non-empty string/
    );
  });

  it("rejects a non-string tax detail field", () => {
    expect(() => sageIntacctAdapter.validateConfig({ taxDetailTaxable: 7 })).toThrow(
      /taxDetailTaxable: must be a string/
    );
  });

  // ---- locationId / deptId (reserved, no format rule — just trimmed) ------------------
  it("trims locationId/deptId in place with no other validation", () => {
    const config: Record<string, unknown> = { locationId: "  loc1  ", deptId: " dept1 " };
    expect(() => sageIntacctAdapter.validateConfig(config)).not.toThrow();
    expect(config.locationId).toBe("loc1");
    expect(config.deptId).toBe("dept1");
  });

  it("a full, valid five-field config passes as a whole", () => {
    expect(() =>
      sageIntacctAdapter.validateConfig({
        billNoTemplate: "{YYYYMMDD}-{SEQ}-EXP",
        taxDetailTaxable: "GST Taxable Purchase",
        taxDetailExempt: "GST Exempt Purchase",
        locationId: "100",
        deptId: "200",
      })
    ).not.toThrow();
  });
});
