// The adapter registry: maps an ExportTargetId to its ExportAdapter implementation. Deliberately
// EMPTY for now — Tasks 5-7 register the sage-intacct, quickbooks/xero/netsuite, and
// custom-csv adapters here. Until an id is registered, resolveAdapter throws for it; that's
// expected, not a bug, until this task's follow-ups land.
import type { ExportAdapter, ExportTargetId } from "./adapter";
import type { Settings } from "@/lib/settings";
import { getActiveTarget } from "@/lib/settings";

const REGISTRY: Record<ExportTargetId, ExportAdapter> = {} as Record<ExportTargetId, ExportAdapter>;

export function resolveAdapter(id: ExportTargetId): ExportAdapter {
  const adapter = REGISTRY[id];
  if (!adapter) throw new Error(`adapter not registered: ${id}`);
  return adapter;
}

export function activeAdapter(settings: Settings): ExportAdapter {
  return resolveAdapter(getActiveTarget(settings));
}
