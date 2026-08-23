"use client";
import { useEffect, useState } from "react";

export type RecategorizeCategory = { id: string; name: string };

/**
 * Category-only recategorize control for a single receipt row on an APPROVED report.
 * Rendered by ReportDetail (reports/[id]) and the approvals detail page (approvals/[id])
 * for FINANCE/ADMIN/the report's approver — see `canRecategorize` in each page.
 *
 * Optimistic: the select flips immediately, PATCHes `@/app/api/receipts/[id]/category`,
 * and reverts to the previous category + shows an inline error on failure. A successful
 * change shows a brief "Category updated" note.
 *
 * The Sage-reclass warning is shown two ways (Plan 11 Global Constraints — the warning
 * informs the decision, not just the aftermath): proactively, from `reportExported` (the
 * report's `sageExportedAt != null` state as of page render) — visible before/while the
 * viewer is choosing a category, whether or not they've changed anything yet — and it also
 * latches on from the PATCH response's `postExport` flag on a successful change (covers the
 * report becoming exported mid-session, after this control first rendered).
 */
export function RecategorizeControl(props: {
  receiptId: string;
  categoryId: string | null;
  categoryName: string | null;
  categories: RecategorizeCategory[];
  reportExported: boolean;
  onRecategorized?: (result: { categoryId: string; categoryName: string; postExport: boolean }) => void;
}) {
  const [categoryId, setCategoryId] = useState(props.categoryId ?? "");
  const [categoryName, setCategoryName] = useState(props.categoryName);
  const [postExportWarning, setPostExportWarning] = useState(props.reportExported);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedNote, setSavedNote] = useState(false);

  useEffect(() => {
    setCategoryId(props.categoryId ?? "");
    setCategoryName(props.categoryName);
  }, [props.categoryId, props.categoryName]);

  // Monotonic latch, never downgrades: if the report is (or becomes) exported, the warning
  // stays up regardless of what a later re-render's `reportExported` says.
  useEffect(() => {
    if (props.reportExported) setPostExportWarning(true);
  }, [props.reportExported]);

  useEffect(() => {
    if (!savedNote) return;
    const timer = setTimeout(() => setSavedNote(false), 3000);
    return () => clearTimeout(timer);
  }, [savedNote]);

  const categoryInList = props.categories.some((c) => c.id === categoryId);

  async function onChange(nextId: string) {
    if (!nextId || nextId === categoryId) return;
    const previousId = categoryId;
    const previousName = categoryName;
    setCategoryId(nextId);
    setError(null);
    setSavedNote(false);
    setSaving(true);
    try {
      const res = await fetch(`/api/receipts/${props.receiptId}/category`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ categoryId: nextId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setCategoryId(previousId);
        setCategoryName(previousName);
        setError(data?.error ?? "could not recategorize receipt");
        return;
      }
      setCategoryName(data.toCategoryName);
      setSavedNote(true);
      if (data.postExport) setPostExportWarning(true);
      props.onRecategorized?.({ categoryId: nextId, categoryName: data.toCategoryName, postExport: !!data.postExport });
    } catch {
      setCategoryId(previousId);
      setCategoryName(previousName);
      setError("could not recategorize receipt — check your connection");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-1">
      <select
        className="w-full max-w-[14rem] rounded border border-line bg-card p-1.5 text-sm text-ink-1 disabled:opacity-50"
        value={categoryId}
        disabled={saving}
        onChange={(e) => onChange(e.target.value)}
      >
        {!categoryId && <option value="">— none —</option>}
        {categoryId && !categoryInList && (
          <option value={categoryId} disabled>
            {categoryName ?? "Unknown"} (inactive)
          </option>
        )}
        {props.categories.map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
      {saving && <p className="text-xs text-ink-3">Saving…</p>}
      {!saving && savedNote && <p className="text-xs text-status-success">Category updated</p>}
      {error && <p className="text-xs text-status-danger">{error}</p>}
      {postExportWarning && (
        <p className="rounded bg-amber-50 px-2 py-1 text-xs text-amber-800">
          Sage already carries the previous code — post a reclass entry there.
        </p>
      )}
    </div>
  );
}
