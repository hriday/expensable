// LiveExportAdapter (Spec: QuickBooks live connector, Task 2): the second shape an
// ExportTargetId can resolve to in the registry (src/lib/export/registry.ts). Unlike
// ExportAdapter (src/lib/export/adapter.ts), which builds a downloadable file, a live adapter
// posts directly to an external accounting API — there is no `build()`/bytes to stream back,
// only post() (create/update records in the external system for a batch of reports) and
// void() (undo/reverse a single previously-posted report). Task 7 will implement the real
// quickbooks-online adapter against this interface; registry.ts registers a stub here in the
// meantime (see registry.ts's REGISTRY entry for "quickbooks-online").
import type { ExportContext, ExportConfigField, ExportTargetId } from "@/lib/export/adapter";

// One row per report id passed to post(): ok=true means the external system now has (or
// already had) a record for this report, with externalId/externalUrl identifying it there;
// ok=false means posting that one report failed and `error` carries a caller-safe message.
// Callers should NOT assume all-or-nothing — a real live adapter may post some reports and
// fail others in the same call.
export interface PostResult {
  reportId: string;
  ok: boolean;
  externalId?: string;
  externalUrl?: string;
  error?: string;
}

export interface LiveExportAdapter {
  id: ExportTargetId;
  label: string;
  kind: "live";
  configSchema: ExportConfigField[];
  // Throws (with a message suitable for surfacing to the caller) when `config` is invalid for
  // this adapter — same contract as ExportAdapter.validateConfig.
  validateConfig(config: unknown): void;
  // Posts the given (already-validated-by-the-caller-as-appropriate) report ids to the
  // external system. Returns one PostResult per report id attempted.
  post(reportIds: string[], ctx: ExportContext): Promise<PostResult[]>;
  // Reverses/undoes a single previously-posted report in the external system.
  void(reportId: string, ctx: ExportContext): Promise<void>;
}

// Discriminates an ExportAdapter | LiveExportAdapter union on `kind` — the shared seam every
// caller of the registry (src/lib/export/registry.ts) that only knows how to download a file
// must check before calling `.build`, since a LiveExportAdapter has no `build`.
export function isLive(a: { kind: string }): a is LiveExportAdapter {
  return a.kind === "live";
}
