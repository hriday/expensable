// The ExportAdapter interface: the seam every accounting-export target (Sage Intacct,
// QuickBooks, Xero, NetSuite, a generic CSV) plugs into. Tasks 5-7 write the actual adapters
// (Sage's wraps src/lib/sage.ts's existing buildSageExport logic); this module only defines
// the shape they implement plus the two supporting request/response types.
import type { Settings } from "@/lib/settings";
import type { ExportTargetId } from "./targets";

export type { ExportTargetId };

// The built export file, ready to stream back as an HTTP response — mirrors what
// buildSageExport's callers (the export route) already do with { csv, ... } today, just
// target-neutral (mimeType lets a non-CSV adapter, e.g. a JSON/XML target, plug in later
// without changing this shape).
export interface ExportResult {
  filename: string;
  mimeType: string;
  content: string;
}

// Everything an adapter's build() needs beyond the report ids themselves: the full app
// Settings (an adapter may read settings this module doesn't know about, e.g. homeCurrency)
// plus its OWN slice of exportConfig (exportConfig[thisTarget] — unknown here since only the
// adapter itself knows its config's shape; each adapter validates it via validateConfig).
export interface ExportContext {
  settings: Settings;
  config: unknown;
  // The acting FINANCE/ADMIN user who triggered this export. Threaded through by the
  // export-dispatch route (Spec E Task 8) so an adapter with an audit/side-effect path (Sage:
  // buildSageExport's "exported by" audit rows + self-dealing guard) can attribute the action.
  // Adapters with no audit hook (generic CSV) simply ignore it. Affects DB side-effects only,
  // never the exported file's bytes.
  actorId: string;
  // true = re-download an already-exported set without re-stamping exportedAt (the Sage
  // adapter forwards this to buildSageExport; the generic adapter mirrors it — skips the
  // stamp and records a report.reexport audit row instead of report.export).
  reexport: boolean;
  // The active export target id this build is running as. The generic adapter records it in
  // its audit rows' detail (the SAME genericCsvAdapter instance serves quickbooks/xero/
  // netsuite/custom-csv, so the row itself must say which one). Optional so a direct
  // lib/test call to an adapter can omit it; the dispatch route always sets it.
  targetId?: ExportTargetId;
}

// Declarative UI descriptor for one field of an adapter's config form — lets the settings
// page render every adapter's configuration generically (a single form-builder driven by
// configSchema) instead of the admin/finance pages hand-coding a form per target the way the
// Task 3 stopgap does for Sage today.
export interface ExportConfigField {
  key: string;
  label: string;
  type: "text" | "select" | "columns" | "toggle" | "number";
  options?: { value: string; label: string }[];
  help?: string;
}

export interface ExportAdapter {
  id: ExportTargetId;
  label: string;
  // "file": produces bytes the caller downloads (every adapter in this module today). A
  // "live" adapter (src/lib/integrations/live-adapter.ts's LiveExportAdapter) instead posts
  // directly to an external API — REGISTRY (./registry.ts) is a union of the two, and callers
  // that only know how to download must narrow on this discriminant (or the isLive guard)
  // before calling build(). Typed as the full union (not a literal "file") so ExportAdapter
  // and LiveExportAdapter share one discriminant shape wherever a caller only has `{ kind }`
  // to go on (e.g. isLive's parameter type) — every ExportAdapter object still always sets it
  // to "file" in practice.
  kind: "file" | "live";
  // Builds the export file for the given (already-validated-by-the-caller-as-appropriate)
  // report ids. Adapters are expected to load rows via loadExportRows (./rows) and group/
  // render them however their target format requires.
  build(reportIds: string[], ctx: ExportContext): Promise<ExportResult>;
  configSchema: ExportConfigField[];
  // Throws (with a message suitable for surfacing to the caller) when `config` is invalid
  // for this adapter — called by the settings write path before persisting exportConfig's
  // slice for this target.
  validateConfig(config: unknown): void;
}
