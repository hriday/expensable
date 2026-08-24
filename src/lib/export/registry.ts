// The adapter registry: maps an ExportTargetId to its ExportAdapter implementation. Task 5
// registered sage-intacct; Task 6 adds quickbooks/xero/netsuite/custom-csv, all four mapped
// to the SAME genericCsvAdapter instance (one config-driven CSV mapper - see
// adapters/generic-csv.ts - distinguished only by which exportConfig[targetId] slice a
// caller passes as ctx.config, not by adapter identity).
import type { ExportAdapter, ExportTargetId } from "./adapter";
import type { Settings } from "@/lib/settings";
import { getActiveTarget } from "@/lib/settings";
import { sageIntacctAdapter } from "./adapters/sage-intacct";
import { genericCsvAdapter } from "./adapters/generic-csv";

const REGISTRY: Record<ExportTargetId, ExportAdapter> = {
  "sage-intacct": sageIntacctAdapter,
  quickbooks: genericCsvAdapter,
  xero: genericCsvAdapter,
  netsuite: genericCsvAdapter,
  "custom-csv": genericCsvAdapter,
};

export function resolveAdapter(id: ExportTargetId): ExportAdapter {
  const adapter = REGISTRY[id];
  if (!adapter) throw new Error(`adapter not registered: ${id}`);
  return adapter;
}

export function activeAdapter(settings: Settings): ExportAdapter {
  return resolveAdapter(getActiveTarget(settings));
}
