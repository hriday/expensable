import { describe, it, expect } from "vitest";
import { exportSettingsCardProps } from "@/lib/export/settings-card-props";
import { SETTINGS_KEYS, type Settings } from "@/lib/settings";

// Fix-round-1 regression test: before this fix, exportSettingsCardProps treated ANY
// non-sage-intacct target (including the new LIVE quickbooks-online) as a generic-CSV target
// and called resolveGenericConfig/defaultConfigFor for it — those only know about the four
// real generic-CSV ids, so defaultConfigFor("quickbooks-online") silently returned
// PRESETS["quickbooks-online"] === undefined. initialConfig/presetConfig came back undefined
// (never {}), which crashed ExportSettingsCard.tsx's `useMemo(() => asColumns(config.columns),
// ...)` reading `.columns` of undefined the instant an activeExportTarget of
// "quickbooks-online" reached /finance/rules or /admin/dimensions. This test fails against
// that behavior (initialConfig undefined, not {}) and passes once a live target is excluded
// from the generic-CSV branch and reports kind: "live" instead.
function blankSettings(overrides: Partial<Settings> = {}): Settings {
  const settings = {} as Settings;
  for (const key of SETTINGS_KEYS) settings[key] = null;
  return { ...settings, ...overrides };
}

describe("exportSettingsCardProps: live target (quickbooks-online)", () => {
  it("never treats the live target as generic-CSV — safe, non-undefined shape", () => {
    const settings = blankSettings({ activeExportTarget: "quickbooks-online" });
    const props = exportSettingsCardProps(settings);

    expect(props.kind).toBe("live");
    expect(props.targetId).toBe("quickbooks-online");
    // The load-bearing assertion: initialConfig must be a usable object, never undefined —
    // that undefined is exactly what crashed ExportSettingsCard's `config.columns` read.
    expect(props.initialConfig).toEqual({});
    expect(props.presetConfig).toBeNull();
    expect(props.columnFieldOptions).toEqual([]);
    // The live adapter now carries a real config schema (payeeMode / singleVendorId / …).
    // ExportSettingsCard early-returns on kind === "live" and doesn't render these, but the
    // prop faithfully reflects the resolved adapter's schema rather than the old empty stub.
    expect(props.configSchema.map((f) => f.key)).toContain("payeeMode");
  });

  it("keeps a real generic-CSV target (custom-csv) generic — unchanged behavior", () => {
    const settings = blankSettings({ activeExportTarget: "custom-csv" });
    const props = exportSettingsCardProps(settings);
    expect(props.kind).toBe("file");
    expect(props.presetConfig).not.toBeNull();
    expect(props.columnFieldOptions.length).toBeGreaterThan(0);
  });

  it("keeps sage-intacct non-generic — unchanged behavior", () => {
    const settings = blankSettings({ activeExportTarget: "sage-intacct" });
    const props = exportSettingsCardProps(settings);
    expect(props.kind).toBe("file");
    expect(props.presetConfig).toBeNull();
    expect(props.columnFieldOptions).toEqual([]);
  });
});
