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
