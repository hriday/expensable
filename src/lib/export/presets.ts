// Spec E Task 7: default GenericCsvConfig presets for the four generic-CSV targets
// (quickbooks/xero/netsuite/custom-csv). Task 6 built the config-DRIVEN mapper
// (adapters/generic-csv.ts) but deliberately shipped with no baked-in defaults — "which
// columns, in what order" is entirely finance's choice, and validateConfig requires the
// WHOLE config to be present. These presets exist so a target that finance hasn't touched
// yet (exportConfig[id] absent/empty) still produces a sensible, immediately-usable export
// instead of an error, and so the settings-page form has sane starting values to render.
//
// Every header below is a GENERIC, conventional column name for that target — never a
// client/company-specific string (see tests/unit/no-client-data.test.ts, which scans every
// git-tracked file for exactly that). Finance is expected to rename headers/reorder columns
// to match their actual chart of accounts once they configure the target for real; these are
// starting points, not a promise of an exact off-the-shelf import mapping for any of the
// three real products named.
import type { ExportTargetId } from "./targets";
import type { Settings } from "@/lib/settings";
import { getExportConfig } from "@/lib/settings";
import { genericCsvAdapter, type GenericCsvConfig } from "./adapters/generic-csv";

export type GenericExportTargetId = "quickbooks" | "xero" | "netsuite" | "custom-csv";

const QUICKBOOKS_PRESET: GenericCsvConfig = {
  columns: [
    { field: "date", header: "Date" },
    { field: "merchant", header: "Vendor" },
    { field: "glCode", header: "Account" },
    { field: "amount", header: "Amount" },
    { field: "currency", header: "Currency" },
    { field: "reason", header: "Memo" },
  ],
  grouping: "per-receipt",
  dateFormat: "us",
  decimalPlaces: 2,
  delimiter: ",",
  includeHeader: true,
  filenameTemplate: "quickbooks-export-{YYYYMMDD}.csv",
};

const XERO_PRESET: GenericCsvConfig = {
  columns: [
    { field: "date", header: "InvoiceDate" },
    { field: "merchant", header: "ContactName" },
    { field: "reason", header: "Description" },
    { field: "amount", header: "UnitAmount" },
    { field: "glCode", header: "AccountCode" },
    { field: "currency", header: "Currency" },
  ],
  grouping: "per-receipt",
  dateFormat: "iso",
  decimalPlaces: 2,
  delimiter: ",",
  includeHeader: true,
  filenameTemplate: "xero-export-{YYYYMMDD}.csv",
};

const NETSUITE_PRESET: GenericCsvConfig = {
  columns: [
    { field: "date", header: "Date" },
    { field: "merchant", header: "Name" },
    { field: "glCode", header: "Account" },
    { field: "amount", header: "Amount" },
    { field: "department", header: "Department" },
    { field: "reason", header: "Memo" },
    { field: "currency", header: "Currency" },
  ],
  grouping: "per-receipt",
  dateFormat: "iso",
  decimalPlaces: 2,
  delimiter: ",",
  includeHeader: true,
  filenameTemplate: "netsuite-export-{YYYYMMDD}.csv",
};

// custom-csv: the brief's minimal default — date, merchant, glCode, cadAmount (CAD-normalized
// so it's meaningful regardless of a receipt's original purchase currency) — for a target that
// by definition has no "conventional" column set of its own to imitate.
const CUSTOM_CSV_PRESET: GenericCsvConfig = {
  columns: [
    { field: "date", header: "Date" },
    { field: "merchant", header: "Merchant" },
    { field: "glCode", header: "GL Code" },
    { field: "cadAmount", header: "Amount (CAD)" },
  ],
  grouping: "per-receipt",
  dateFormat: "iso",
  decimalPlaces: 2,
  delimiter: ",",
  includeHeader: true,
  filenameTemplate: "export-{YYYYMMDD}.csv",
};

export const PRESETS: Record<GenericExportTargetId, GenericCsvConfig> = {
  quickbooks: QUICKBOOKS_PRESET,
  xero: XERO_PRESET,
  netsuite: NETSUITE_PRESET,
  "custom-csv": CUSTOM_CSV_PRESET,
};

function isGenericTarget(id: ExportTargetId): id is GenericExportTargetId {
  return id !== "sage-intacct";
}

// defaultConfigFor: the preset for a generic-CSV target. sage-intacct deliberately has NO
// preset here and throws instead of returning a made-up GenericCsvConfig — it is not a
// generic-CSV target at all (it has its own adapter, its own config shape, its own
// validateConfig — see adapters/sage-intacct.ts), so "defaulting" it to a GenericCsvConfig
// would be silently wrong rather than merely incomplete. Callers that may be handed any
// ExportTargetId (not just the four generic ones) should branch on the id themselves before
// calling this, the same way resolveGenericConfig below does.
export function defaultConfigFor(id: ExportTargetId): GenericCsvConfig {
  if (!isGenericTarget(id)) {
    throw new Error(
      `defaultConfigFor: "${id}" is not a generic-CSV target — it has its own adapter/config, not a GenericCsvConfig preset`
    );
  }
  return PRESETS[id];
}

// resolveGenericConfig: reads finance's saved exportConfig[id] slice and falls back to
// defaultConfigFor(id) when that slice is absent, empty, or fails the adapter's own
// validateConfig (e.g. a half-filled-in config saved before finance finished configuring the
// target) — so a generic target NEVER produces "config invalid" errors, only ever a sensible
// default or finance's real customization. Deliberately never throws (same permissive,
// default-instead-of-throw philosophy as getActiveTarget/getExportConfig in
// src/lib/settings.ts) since a read must not fail whatever page/export called it.
//
// No production code calls this yet — there is no export-dispatch route to build ExportContext
// from saved settings (that's Task 8's job); this is exported cleanly now so Task 8 has a ready
// seam. // consumed by the export dispatch route (Task 8)
export function resolveGenericConfig(settings: Settings, id: GenericExportTargetId): GenericCsvConfig {
  const saved = getExportConfig(settings)[id];
  if (saved && typeof saved === "object" && !Array.isArray(saved) && Object.keys(saved).length > 0) {
    try {
      genericCsvAdapter.validateConfig(saved);
      return saved as GenericCsvConfig;
    } catch {
      // fall through to the default below — an invalid/half-written saved config is treated
      // the same as an absent one, never surfaced as a read-time error.
    }
  }
  return defaultConfigFor(id);
}
