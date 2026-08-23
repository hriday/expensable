"use client";
import { useEffect, useState } from "react";

export type ReassignEntity = { id: string; name: string; code: string };

/**
 * Entity-only (Sage LOCATION_ID) reassignment control for a single receipt row, rendered
 * beside RecategorizeControl on the report detail page for FINANCE/ADMIN viewers who don't
 * own the report (Plan 13 Task 2). Unlike RecategorizeControl this is not gated to APPROVED
 * reports — reassignReceiptEntity (src/lib/reassign-entity.ts) allows any receipt/report
 * status, since entity is a finance-only dimension with no approval workflow of its own.
 *
 * Optimistic + warning pattern mirrors RecategorizeControl exactly: the select flips
 * immediately, PATCHes `@/app/api/receipts/[id]/entity`, and reverts + shows an inline error
 * on failure. The Sage-reclass warning is shown both proactively (from `reportExported`,
 * visible before any change) and latched on from the PATCH response's `postExport` flag.
 */
export function EntityReassignControl(props: {
  receiptId: string;
  entityId: string;
  entityName: string;
  entities: ReassignEntity[];
  reportExported: boolean;
  onReassigned?: (result: { entityId: string; entityName: string; postExport: boolean }) => void;
}) {
  const [entityId, setEntityId] = useState(props.entityId);
  const [entityName, setEntityName] = useState(props.entityName);
  const [postExportWarning, setPostExportWarning] = useState(props.reportExported);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState(false);

  useEffect(() => {
    setEntityId(props.entityId);
    setEntityName(props.entityName);
  }, [props.entityId, props.entityName]);

  // Monotonic latch, never downgrades — same as RecategorizeControl.
  useEffect(() => {
    if (props.reportExported) setPostExportWarning(true);
  }, [props.reportExported]);

  useEffect(() => {
    if (!savedNote) return;
    const timer = setTimeout(() => setSavedNote(false), 3000);
    return () => clearTimeout(timer);
  }, [savedNote]);

  const entityInList = props.entities.some((e) => e.id === entityId);

  async function onChange(nextId: string) {
    if (!nextId || nextId === entityId) return;
    const previousId = entityId;
    const previousName = entityName;
    setEntityId(nextId);
    setError(null);
    setSavedNote(false);
    setSaving(true);
    try {
      const res = await fetch(`/api/receipts/${props.receiptId}/entity`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ entityId: nextId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setEntityId(previousId);
        setEntityName(previousName);
        setError(data?.error ?? "could not reassign entity");
        return;
      }
      setEntityName(data.toEntityName);
      setSavedNote(true);
      if (data.postExport) setPostExportWarning(true);
      props.onReassigned?.({ entityId: nextId, entityName: data.toEntityName, postExport: !!data.postExport });
    } catch {
      setEntityId(previousId);
      setEntityName(previousName);
      setError("could not reassign entity — check your connection");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-1">
      <select
        className="w-full max-w-[14rem] rounded border border-line bg-card p-1.5 text-sm text-ink-1 disabled:opacity-50"
        value={entityId}
        disabled={saving}
        onChange={(e) => onChange(e.target.value)}
      >
        {entityId && !entityInList && (
          <option value={entityId} disabled>
            {entityName} (inactive)
          </option>
        )}
        {props.entities.map((e) => (
          <option key={e.id} value={e.id}>
            {e.name} ({e.code})
          </option>
        ))}
      </select>
      {saving && <p className="text-xs text-ink-3">Saving…</p>}
      {!saving && savedNote && <p className="text-xs text-status-success">Entity updated</p>}
      {error && <p className="text-xs text-status-danger">{error}</p>}
      {postExportWarning && (
        <p className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">
          Sage already carries the previous location — post a reclass entry there.
        </p>
      )}
    </div>
  );
}
