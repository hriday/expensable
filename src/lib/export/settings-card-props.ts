// Server-side prop builder for <ExportSettingsCard> (Spec E Task 10). The card is a
// "use client" component and therefore may NOT import the adapter registry / presets /
// generic-csv modules directly — those pull in "@/lib/db" (Prisma) and are server-only. This
// module runs on the server (page render), reads everything the card needs off the resolved
// adapter + saved settings, and returns a fully SERIALIZABLE object the two settings pages
// (finance/rules, admin/dimensions) spread straight into the client card. Keeping this in one
// place means both pages render the card identically with zero duplicated wiring.
import type { ExportConfigField, ExportTargetId } from "./adapter";
import { activeAdapter } from "./registry";
import { defaultConfigFor, resolveGenericConfig, type GenericExportTargetId } from "./presets";
import { FIELD_CATALOG } from "./adapters/generic-csv";
import { getActiveTarget, getExportConfig, type Settings } from "@/lib/settings";
import { isLive } from "@/lib/integrations/live-adapter";

// One-line, target-neutral descriptions surfaced under the card's target header. Generic
// (never client-specific — see tests/unit/no-client-data.test.ts).
const TARGET_DESCRIPTIONS: Record<ExportTargetId, string> = {
  "sage-intacct":
    "Bill numbering and tax-detail names stamped onto every line of the Sage Intacct AP bill-import CSV.",
  quickbooks: "Column mapping and format for the QuickBooks CSV import.",
  xero: "Column mapping and format for the Xero CSV import.",
  netsuite: "Column mapping and format for the NetSuite CSV import.",
  "custom-csv": "A fully custom CSV — choose exactly which columns to emit, in what order.",
  "quickbooks-online": "Posts directly to QuickBooks Online via its API — no CSV download.",
};

// Human labels for the generic-CSV column field ids (the id catalog itself lives in
// generic-csv.ts's FIELD_CATALOG; this is only the display text for the column mapper's
// field-select). Any id without an entry falls back to its raw id.
const FIELD_LABELS: Record<string, string> = {
  date: "Date",
  merchant: "Merchant",
  glCode: "GL code",
  category: "Category",
  amount: "Amount (original currency)",
  currency: "Currency",
  cadAmount: "Amount (CAD)",
  taxCad: "Tax (CAD)",
  reclaimableCad: "Reclaimable tax (CAD)",
  jurisdiction: "Tax jurisdiction",
  entity: "Entity code",
  department: "Department",
  owner: "Owner",
  report: "Report name",
  reason: "Business reason",
  reportTotalCad: "Report total (CAD)",
  billNo: "Bill number",
  exportedAt: "Exported at",
};

export interface ExportSettingsCardProps {
  targetId: ExportTargetId;
  targetLabel: string;
  targetDescription: string;
  // "file": the existing Sage/generic-CSV config form applies. "live": there is no
  // downloadable-file config to render here at all (a live adapter posts to an external API) —
  // the card must render a placeholder instead of the CSV column mapper/scalar-field form. See
  // ExportSettingsCard.tsx's early return on this field.
  kind: "file" | "live";
  configSchema: ExportConfigField[];
  // The form's starting values: the target's saved config, or (for a generic-CSV target with
  // nothing saved yet) its preset — always a usable object, never undefined. Empty ({}) for a
  // live target, which has no GenericCsvConfig/columns to seed the form with.
  initialConfig: Record<string, unknown>;
  // The preset a generic-CSV target's "Load defaults" button restores; null for Sage and for a
  // live target (neither has a GenericCsvConfig preset).
  presetConfig: Record<string, unknown> | null;
  // Field-select options for the generic-CSV column mapper; empty for Sage and for a live
  // target.
  columnFieldOptions: { value: string; label: string }[];
}

export function exportSettingsCardProps(settings: Settings): ExportSettingsCardProps {
  const targetId = getActiveTarget(settings);
  const adapter = activeAdapter(settings);
  const live = isLive(adapter);
  // A live target (e.g. quickbooks-online) is NEVER treated as a generic-CSV target — it has
  // no GenericCsvConfig, so defaultConfigFor/resolveGenericConfig (which only know about the
  // four real generic-CSV ids) must never be called for it. Before this fix, `isGeneric` was
  // simply `targetId !== "sage-intacct"`, which wrongly included quickbooks-online and made
  // defaultConfigFor throw / PRESETS[id] resolve to undefined — see the incident this guard
  // fixes: /finance/rules and /admin/dimensions render-crashing on initialConfig/presetConfig
  // being undefined once quickbooks-online was set active.
  const isGeneric = !live && targetId !== "sage-intacct";

  const savedSlice = getExportConfig(settings)[targetId];
  const savedSage =
    savedSlice !== null && typeof savedSlice === "object" && !Array.isArray(savedSlice)
      ? (savedSlice as Record<string, unknown>)
      : {};

  const initialConfig: Record<string, unknown> = live
    ? {}
    : isGeneric
      ? // resolveGenericConfig returns saved-if-valid else the preset — always a full, usable
        // GenericCsvConfig, so the generic form never opens on a broken/half-written config.
        (resolveGenericConfig(settings, targetId as GenericExportTargetId) as unknown as Record<string, unknown>)
      : savedSage;

  const presetConfig: Record<string, unknown> | null = isGeneric
    ? (defaultConfigFor(targetId) as unknown as Record<string, unknown>)
    : null;

  const columnFieldOptions = isGeneric
    ? Object.keys(FIELD_CATALOG).map((id) => ({ value: id, label: FIELD_LABELS[id] ?? id }))
    : [];

  return {
    targetId,
    targetLabel: adapter.label,
    targetDescription: TARGET_DESCRIPTIONS[targetId],
    kind: live ? "live" : "file",
    configSchema: adapter.configSchema,
    initialConfig,
    presetConfig,
    columnFieldOptions,
  };
}
