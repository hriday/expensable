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
import { getConnection } from "@/lib/integrations/connection-store";
import type { QboLiveConfig } from "@/lib/integrations/quickbooks/mapping";
import type { XeroLiveConfig } from "@/lib/integrations/xero/mapping";
import type { NetSuiteLiveConfig } from "@/lib/integrations/netsuite/mapping";
import type { SageLiveConfig } from "@/lib/integrations/sage/mapping";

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
  "xero-online": "Posts approved reports directly to Xero as ACCPAY bills via its API — no CSV download.",
  "netsuite-online": "Posts approved reports directly to NetSuite as Vendor Bills via its API — no CSV download.",
  "sage-intacct-live": "Posts approved reports directly to Sage Intacct as AP bills via its API — no CSV download.",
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

  // Live target: previously always {} (a placeholder-only card had nothing to seed). Now the
  // card renders a real QBO config form, so the saved slice (if any) is the form's starting
  // values — same "whatever's stored, or {}" rule Sage's non-generic branch already uses below
  // (savedSage), just under a different name here for readability at the call site.
  const initialConfig: Record<string, unknown> = live
    ? savedSage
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

// Server prop builder for the QuickBooks live-connector panel (Task 10), rendered by
// <LiveExportPanel> on /finance/export. Same rationale as exportSettingsCardProps above:
// connection-store.ts and getSettings
// both reach into "@/lib/db", so the "use client" panel must never import them directly — this
// runs at page-render time and hands the client a plain, fully-serializable object.
//
// Deliberately independent of the ACTIVE export target: /finance/export always knows whether
// QuickBooks is connected and how it's configured, regardless of which target is selected right
// now, so switching the dropdown to quickbooks-online client-side never needs a second
// server round-trip just to learn connection state.
export interface QuickBooksPanelProps {
  connected: boolean;
  realmId: string | null;
  config: QboLiveConfig;
}

export async function quickbooksPanelProps(settings: Settings): Promise<QuickBooksPanelProps> {
  const connection = await getConnection("quickbooks");
  const slice = getExportConfig(settings)["quickbooks-online"];
  const config = (
    slice !== null && typeof slice === "object" && !Array.isArray(slice) ? slice : {}
  ) as QboLiveConfig;
  return {
    connected: connection !== null && connection.status === "connected",
    realmId: connection?.realmId ?? null,
    config,
  };
}

// Server prop builder for the Xero live-connector panel (Task 8) — mirrors
// quickbooksPanelProps above exactly, same rationale: connection-store.ts/getSettings both
// reach into "@/lib/db", so the "use client" panel must never import them directly. Also
// deliberately independent of the ACTIVE export target, for the same reason as
// quickbooksPanelProps: /finance/export always knows Xero's connection state regardless of
// which target is selected right now.
//
// `getConnection("xero")`'s `realmId` field actually stores the Xero tenant id (the column is
// named generically because AccountingConnection is shared across providers) — orgName is the
// human-readable org name Xero returns during OAuth (see the xero callback route), which is
// what the panel displays instead of the raw tenant id.
export interface XeroPanelProps {
  connected: boolean;
  orgName: string | null;
  config: XeroLiveConfig;
}

export async function xeroPanelProps(settings: Settings): Promise<XeroPanelProps> {
  const connection = await getConnection("xero");
  const slice = getExportConfig(settings)["xero-online"];
  const config = (
    slice !== null && typeof slice === "object" && !Array.isArray(slice) ? slice : {}
  ) as XeroLiveConfig;
  return {
    connected: connection !== null && connection.status === "connected",
    orgName: connection?.orgName ?? null,
    config,
  };
}

// Server prop builder for the Sage Intacct live-connector panel (Task 8) — mirrors
// xeroPanelProps above exactly, same rationale: connection-store.ts/getSettings both reach
// into "@/lib/db", so the "use client" panel must never import them directly. Also
// deliberately independent of the ACTIVE export target, for the same reason as
// quickbooksPanelProps/xeroPanelProps.
//
// Sage has no OAuth realm/tenant id — `getConnection("sage")`'s `realmId` field stores the
// Sage company id instead (see validateAndSaveSageConnection in sage/connect.ts, which passes
// creds.companyId as the realmId argument to saveConnection).
export interface SagePanelProps {
  connected: boolean;
  companyId: string | null;
  config: SageLiveConfig;
}

export async function sagePanelProps(settings: Settings): Promise<SagePanelProps> {
  const connection = await getConnection("sage");
  const slice = getExportConfig(settings)["sage-intacct-live"];
  const config = (
    slice !== null && typeof slice === "object" && !Array.isArray(slice) ? slice : {}
  ) as SageLiveConfig;
  return {
    connected: connection !== null && connection.status === "connected",
    companyId: connection?.realmId ?? null,
    config,
  };
}

// Server prop builder for the NetSuite live-connector panel — mirrors xeroPanelProps (OAuth
// connector). getConnection("netsuite")'s realmId holds the NetSuite account id; orgName is the
// friendly "NetSuite <account>" label the callback stored.
export interface NetSuitePanelProps {
  connected: boolean;
  orgLabel: string | null;
  config: NetSuiteLiveConfig;
}

export async function netsuitePanelProps(settings: Settings): Promise<NetSuitePanelProps> {
  const connection = await getConnection("netsuite");
  const slice = getExportConfig(settings)["netsuite-online"];
  const config = (
    slice !== null && typeof slice === "object" && !Array.isArray(slice) ? slice : {}
  ) as NetSuiteLiveConfig;
  return {
    connected: connection !== null && connection.status === "connected",
    orgLabel: connection?.orgName ?? null,
    config,
  };
}
