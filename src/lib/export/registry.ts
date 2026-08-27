// The adapter registry: maps an ExportTargetId to its ExportAdapter (file, downloadable) OR
// LiveExportAdapter (live, posts to an external API — src/lib/integrations/live-adapter.ts)
// implementation. Task 5 registered sage-intacct; Task 6 adds
// quickbooks/xero/netsuite/custom-csv, all four mapped to the SAME genericCsvAdapter instance
// (one config-driven CSV mapper - see adapters/generic-csv.ts - distinguished only by which
// exportConfig[targetId] slice a caller passes as ctx.config, not by adapter identity).
// quickbooks-online is the first LIVE target — registered here as a temporary stub (Task 7
// swaps in the real adapter) so every other module that widens against the full
// ExportTargetId union (targets.ts) sees a complete registry from this task forward. Any
// caller that only knows how to download a file (e.g. the CSV dispatch route) MUST narrow
// with isLive()/`kind === "file"` before calling `.build` — resolveAdapter/activeAdapter
// return the union, not a bare ExportAdapter, on purpose.
import type { ExportAdapter, ExportTargetId } from "./adapter";
import type { Settings } from "@/lib/settings";
import { getActiveTarget } from "@/lib/settings";
import { sageIntacctAdapter } from "./adapters/sage-intacct";
import { genericCsvAdapter } from "./adapters/generic-csv";
import type { LiveExportAdapter } from "@/lib/integrations/live-adapter";
import { quickbooksOnlineAdapter } from "@/lib/integrations/quickbooks/adapter";

// xero-online: second LIVE target, registered here as a temporary stub — mirrors exactly how
// quickbooks-online was introduced above. A later task swaps this stub for
// `import { xeroOnlineAdapter } from "@/lib/integrations/xero/adapter"`.
const xeroOnlineStub: LiveExportAdapter = {
  id: "xero-online",
  label: "Xero (live sync)",
  kind: "live",
  configSchema: [],
  validateConfig() {},
  async post() {
    return [];
  },
  async void() {},
};

const REGISTRY: Record<ExportTargetId, ExportAdapter | LiveExportAdapter> = {
  "sage-intacct": sageIntacctAdapter,
  quickbooks: genericCsvAdapter,
  xero: genericCsvAdapter,
  netsuite: genericCsvAdapter,
  "custom-csv": genericCsvAdapter,
  "quickbooks-online": quickbooksOnlineAdapter,
  "xero-online": xeroOnlineStub,
};

export function resolveAdapter(id: ExportTargetId): ExportAdapter | LiveExportAdapter {
  const adapter = REGISTRY[id];
  if (!adapter) throw new Error(`adapter not registered: ${id}`);
  return adapter;
}

export function activeAdapter(settings: Settings): ExportAdapter | LiveExportAdapter {
  return resolveAdapter(getActiveTarget(settings));
}
