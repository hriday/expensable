// The adapter registry: maps an ExportTargetId to its ExportAdapter implementation. Task 5
// registers sage-intacct here; quickbooks/xero/netsuite and custom-csv (Tasks 6-7) are still
// unregistered. Until an id is registered, resolveAdapter throws for it; that's expected, not
// a bug, until those follow-ups land.
import type { ExportAdapter, ExportTargetId } from "./adapter";
import type { Settings } from "@/lib/settings";
import { getActiveTarget } from "@/lib/settings";
import { sageIntacctAdapter } from "./adapters/sage-intacct";

const REGISTRY: Record<ExportTargetId, ExportAdapter> = {
  "sage-intacct": sageIntacctAdapter,
} as Record<ExportTargetId, ExportAdapter>;

export function resolveAdapter(id: ExportTargetId): ExportAdapter {
  const adapter = REGISTRY[id];
  if (!adapter) throw new Error(`adapter not registered: ${id}`);
  return adapter;
}

export function activeAdapter(settings: Settings): ExportAdapter {
  return resolveAdapter(getActiveTarget(settings));
}
