import { describe, it, expect } from "vitest";
import {
  SETTINGS_KEYS,
  EXPORT_TARGET_IDS,
  getActiveTarget,
  getExportConfig,
  getExportConfigField,
  mergeExportConfigTarget,
  type Settings,
} from "@/lib/settings";

// Spec E Task 3 (de-Sage-ify export settings): pure, db-free coverage of the new
// activeExportTarget/exportConfig shape and its read/merge helpers. setSettingTx's write-side
// validation (rejects malformed JSON, non-object, unknown target ids) needs a real db
// transaction to exercise and lives in tests/db instead (see tests/db/admin-categories.test.ts's
// "settings" describe block and tests/db/settings-export-migration.test.ts).

function blankSettings(overrides: Partial<Settings> = {}): Settings {
  const settings = {} as Settings;
  for (const key of SETTINGS_KEYS) settings[key] = null;
  return { ...settings, ...overrides };
}

describe("SETTINGS_KEYS", () => {
  it("no longer carries the five Sage-named keys", () => {
    expect(SETTINGS_KEYS).not.toContain("sageLocationId");
    expect(SETTINGS_KEYS).not.toContain("sageDeptId");
    expect(SETTINGS_KEYS).not.toContain("sageTaxDetailTaxable");
    expect(SETTINGS_KEYS).not.toContain("sageTaxDetailExempt");
    expect(SETTINGS_KEYS).not.toContain("sageBillNoTemplate");
  });

  it("carries the neutral activeExportTarget + exportConfig pair", () => {
    expect(SETTINGS_KEYS).toContain("activeExportTarget");
    expect(SETTINGS_KEYS).toContain("exportConfig");
  });
});

describe("EXPORT_TARGET_IDS", () => {
  it("lists the known accounting-export targets, sage-intacct included", () => {
    expect(EXPORT_TARGET_IDS).toEqual([
      "sage-intacct",
      "quickbooks",
      "xero",
      "netsuite",
      "custom-csv",
      "quickbooks-online",
      "xero-online",
      "sage-intacct-live",
      "netsuite-online",
    ]);
  });
});

describe("getActiveTarget", () => {
  it("defaults to sage-intacct when unset", () => {
    expect(getActiveTarget(blankSettings())).toBe("sage-intacct");
  });

  it("returns the configured target when it's a known id", () => {
    expect(getActiveTarget(blankSettings({ activeExportTarget: "quickbooks" }))).toBe("quickbooks");
  });

  it("falls back to the default for an unrecognized stored value (defensive - setSettingTx should never let this happen)", () => {
    expect(getActiveTarget(blankSettings({ activeExportTarget: "not-a-real-target" }))).toBe("sage-intacct");
  });
});

describe("getExportConfig", () => {
  it("returns {} when exportConfig is unset", () => {
    expect(getExportConfig(blankSettings())).toEqual({});
  });

  it("returns {} for malformed JSON (defensive read, never throws)", () => {
    expect(getExportConfig(blankSettings({ exportConfig: "{not json" }))).toEqual({});
  });

  it("returns {} when the JSON parses but isn't a plain object (array/primitive)", () => {
    expect(getExportConfig(blankSettings({ exportConfig: "[1,2,3]" }))).toEqual({});
    expect(getExportConfig(blankSettings({ exportConfig: '"just a string"' }))).toEqual({});
  });

  it("parses a well-formed multi-target blob", () => {
    const raw = JSON.stringify({ "sage-intacct": { billNoTemplate: "{YYYYMMDD}-{SEQ}" }, quickbooks: { realmId: "123" } });
    expect(getExportConfig(blankSettings({ exportConfig: raw }))).toEqual({
      "sage-intacct": { billNoTemplate: "{YYYYMMDD}-{SEQ}" },
      quickbooks: { realmId: "123" },
    });
  });
});

describe("getExportConfigField", () => {
  it("returns null when exportConfig is unset", () => {
    expect(getExportConfigField(blankSettings(), "sage-intacct", "billNoTemplate")).toBeNull();
  });

  it("returns null when the target is present but the field is absent", () => {
    const settings = blankSettings({ exportConfig: JSON.stringify({ "sage-intacct": { locationId: "L1" } }) });
    expect(getExportConfigField(settings, "sage-intacct", "billNoTemplate")).toBeNull();
  });

  it("returns null when the field's value isn't a string", () => {
    const settings = blankSettings({ exportConfig: JSON.stringify({ "sage-intacct": { locationId: 42 } }) });
    expect(getExportConfigField(settings, "sage-intacct", "locationId")).toBeNull();
  });

  it("returns the string value when present", () => {
    const settings = blankSettings({ exportConfig: JSON.stringify({ "sage-intacct": { billNoTemplate: "X-{SEQ}" } }) });
    expect(getExportConfigField(settings, "sage-intacct", "billNoTemplate")).toBe("X-{SEQ}");
  });
});

describe("mergeExportConfigTarget", () => {
  it("builds a fresh exportConfig JSON string when nothing was previously set", () => {
    const merged = mergeExportConfigTarget(blankSettings(), "sage-intacct", { billNoTemplate: "X-{SEQ}" });
    expect(JSON.parse(merged)).toEqual({ "sage-intacct": { billNoTemplate: "X-{SEQ}" } });
  });

  it("merges into the target's existing fields without dropping the ones not in the patch", () => {
    const settings = blankSettings({ exportConfig: JSON.stringify({ "sage-intacct": { billNoTemplate: "X-{SEQ}", locationId: "L1" } }) });
    const merged = mergeExportConfigTarget(settings, "sage-intacct", { locationId: "L2" });
    expect(JSON.parse(merged)).toEqual({ "sage-intacct": { billNoTemplate: "X-{SEQ}", locationId: "L2" } });
  });

  it("leaves other targets in the blob untouched", () => {
    const settings = blankSettings({ exportConfig: JSON.stringify({ "sage-intacct": { billNoTemplate: "X-{SEQ}" }, quickbooks: { realmId: "123" } }) });
    const merged = mergeExportConfigTarget(settings, "sage-intacct", { locationId: "L1" });
    expect(JSON.parse(merged)).toEqual({
      "sage-intacct": { billNoTemplate: "X-{SEQ}", locationId: "L1" },
      quickbooks: { realmId: "123" },
    });
  });
});
