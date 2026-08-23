"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatMoney } from "@/lib/format";
import { RecategorizeControl } from "@/components/RecategorizeControl";
import { EntityReassignControl, type ReassignEntity } from "@/components/EntityReassignControl";

type ReportStatusString = "DRAFT" | "SUBMITTED" | "APPROVED" | "REJECTED";

type ReportReceipt = {
  id: string;
  merchant: string | null;
  merchantNormalized: string | null;
  purchaseDate: string | null;
  total: string | number | null;
  currency: string | null;
  homeAmount: string | number | null;
  reason: string | null;
  categoryId: string | null;
  categoryName: string | null;
  entityId: string;
  entityName: string;
  tripId: string | null;
  tripLabel: string | null;
};

export type ReportDetailData = {
  id: string;
  name: string;
  status: ReportStatusString;
  submittedAt: string | null;
  decidedAt: string | null;
  approverComment: string | null;
  ownerId: string;
  owner: { displayName: string; email: string };
  receipts: ReportReceipt[];
  // Finance-facing: only ever populated for FINANCE/ADMIN viewers (see the page's server
  // component and the GET /api/reports/[id] route) — null for everyone else, including the
  // report's own owner. The badge below gates purely on presence, not a role prop, since
  // this component doesn't otherwise distinguish finance/admin from other viewers.
  paidAt: string | null;
  paidByName: string | null;
  // Whether this report has already been Sage-exported — drives RecategorizeControl's
  // proactive "post a reclass entry" warning (Plan 11 Task 1). Harmless to populate for
  // every viewer; only actually rendered when canRecategorize is also true.
  postExport: boolean;
  // Dual approval (Plan 14 Task 2): who gave the first approval, and whether the report is
  // still awaiting the second. Visible to owner + approver views alike — see the page's
  // server component (getReportForUser now grants read access to the resolved second
  // approver too).
  firstApprovedByName: string | null;
  pendingSecond: boolean;
};

type UnfiledReceipt = {
  id: string;
  scanStatus: "PENDING" | "SCANNED" | "FAILED";
  merchant: string | null;
  merchantNormalized: string | null;
  purchaseDate: string | null;
  total: string | number | null;
  currency: string | null;
  homeAmount: string | number | null;
  tripId: string | null;
};

const STATUS_STYLES: Record<ReportStatusString, string> = {
  DRAFT: "bg-inset text-ink-2",
  SUBMITTED: "bg-blue-100 text-blue-800",
  APPROVED: "bg-green-100 text-green-800",
  REJECTED: "bg-red-100 text-red-800",
};

function rowTotal(r: { total: string | number | null; currency: string | null; homeAmount: string | number | null }) {
  if (r.homeAmount != null) return formatMoney(r.homeAmount, "CAD");
  if (r.total != null && r.currency) return formatMoney(r.total, r.currency);
  return "—";
}

function hasReason(r: { reason: string | null }): boolean {
  return !!r.reason && r.reason.trim() !== "";
}

function hasCategory(r: { categoryId: string | null }): boolean {
  return !!r.categoryId;
}

function toDetailData(raw: ReportDetailData): ReportDetailData {
  // GET /api/reports/[id] returns the plain Prisma row: `firstApprovedById` (scalar) +
  // `firstApprovedBy` (relation, `{displayName}` per getReportForUser's include) rather
  // than this component's flattened `firstApprovedByName` — same seam as the
  // category/entity relation casts below. reloadReport only ever runs while the report is
  // DRAFT (editable) or right after submit (still no first approval yet) or REJECTED
  // (reopen), so pendingSecond is expected to be false in every path that actually reloads
  // today — computed properly anyway so this stays correct if that ever changes.
  const rawTop = raw as unknown as { firstApprovedById?: string | null; firstApprovedBy?: { displayName: string } | null };
  return {
    id: raw.id,
    name: raw.name,
    status: raw.status,
    submittedAt: raw.submittedAt,
    decidedAt: raw.decidedAt,
    approverComment: raw.approverComment,
    ownerId: raw.ownerId,
    owner: raw.owner,
    paidAt: raw.paidAt,
    paidByName: raw.paidByName,
    // GET /api/reports/[id] doesn't return `postExport` at all, so this always evaluates to
    // `false` after a reload (raw.postExport is undefined there) — it does NOT preserve
    // whatever the component's prior state was. That's harmless today only because
    // reloadReport is never actually called while canRecategorize could be true:
    // reloadReport only runs from `editable`/`reopen`-gated actions below (DRAFT/REJECTED),
    // and canRecategorize is APPROVED-only.
    postExport: raw.postExport ?? false,
    firstApprovedByName: rawTop.firstApprovedBy?.displayName ?? null,
    pendingSecond: raw.status === "SUBMITTED" && !!rawTop.firstApprovedById,
    receipts: raw.receipts.map((r) => {
      // Same shape mismatch as above: GET /api/reports/[id]'s raw receipts carry a
      // `category: { name }` relation, not this component's flattened `categoryName` field,
      // so `r.categoryName` is also always undefined post-reload. Fall back to the relation
      // shape so this seam stays safe if reloadReport ever does run on an APPROVED view.
      const rawReceipt = r as unknown as {
        categoryName?: string | null;
        category?: { name: string } | null;
        entityName?: string;
        entity?: { name: string } | null;
        tripLabel?: string | null;
      };
      return {
        id: r.id,
        merchant: r.merchant,
        merchantNormalized: r.merchantNormalized,
        purchaseDate: r.purchaseDate,
        total: r.total,
        currency: r.currency,
        homeAmount: r.homeAmount,
        reason: r.reason,
        categoryId: r.categoryId,
        categoryName: rawReceipt.categoryName ?? rawReceipt.category?.name ?? null,
        entityId: r.entityId,
        entityName: rawReceipt.entityName ?? rawReceipt.entity?.name ?? r.entityName,
        tripId: r.tripId,
        // GET /api/reports/[id] now computes tripLabel server-side and strips the raw `trip`
        // relation before it ships (so a legacy/foreign trip's owner email never reaches the
        // browser) — just read it straight off the wire.
        tripLabel: rawReceipt.tripLabel ?? null,
      };
    }),
  };
}

export function ReportDetail(props: {
  report: ReportDetailData;
  // The report owner's trips (Plan 22) — empty for an approver/finance/admin viewer, per
  // the page's server component (only ever populated when report.ownerId === currentUserId).
  trips: { id: string; label: string; active: boolean }[];
  currentUserId: string;
  canOpenReceipts: boolean;
  // FINANCE/ADMIN or the report's resolved approver, on an APPROVED report (Plan 11 Task
  // 1) — see the page's server component for how this is computed. `categories` is the
  // active-category list to populate the select; empty/unused when this is false.
  canRecategorize: boolean;
  categories: { id: string; name: string }[];
  // FINANCE/ADMIN viewers who don't own this report (Plan 13 Task 2) — entity is a
  // finance-only dimension, so unlike canRecategorize there's no approver exception, and it
  // isn't gated to APPROVED reports (see the page's server component +
  // reassignReceiptEntity's own authorization for why). `entities` is the active-entity list
  // to populate the select; empty/unused when this is false.
  canReassignEntity: boolean;
  entities: ReassignEntity[];
}) {
  const router = useRouter();
  const [report, setReport] = useState(props.report);
  const [name, setName] = useState(props.report.name);
  const [savingName, setSavingName] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  // Set on any submit failure — highlights whichever per-receipt requirement(s) (reason,
  // category) are actually missing, not necessarily the one named in the error message.
  const [showSubmitIssues, setShowSubmitIssues] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const [unfiled, setUnfiled] = useState<UnfiledReceipt[]>([]);
  const [unfiledLoading, setUnfiledLoading] = useState(false);
  const [unfiledError, setUnfiledError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [adding, setAdding] = useState(false);

  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  // Separate sequence counter for reloadReport — kept independent of
  // refreshUnfiled's seqRef so the two unrelated fetches can't invalidate
  // each other.
  const reportSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => setName(report.name), [report.name]);

  const isOwner = report.ownerId === props.currentUserId;
  const editable = isOwner && report.status === "DRAFT";
  const recategorizeable = props.canRecategorize && report.status === "APPROVED";
  // Plan 14 Task 1: the owner can delete any non-APPROVED report (DRAFT, SUBMITTED, or
  // REJECTED) — widened from Plan 11's draft-that-was-never-submitted-only rule. Hidden for
  // APPROVED and for non-owners, mirroring deleteReport's own owner-only/status contract
  // (src/lib/reports.ts) so this control never renders for a report the API would reject.
  const deletable = isOwner && report.status !== "APPROVED";

  const refreshUnfiled = useCallback(async () => {
    const seq = ++seqRef.current;
    setUnfiledLoading(true);
    try {
      const res = await fetch("/api/receipts?unfiled=1");
      const data = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (!res.ok || data === null) {
        setUnfiledError(data?.error ?? "failed to load unfiled receipts");
        return;
      }
      setUnfiledError(null);
      setUnfiled(data.receipts.filter((r: UnfiledReceipt) => r.scanStatus === "SCANNED"));
    } catch {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setUnfiledError("failed to load unfiled receipts — check your connection");
    } finally {
      if (mountedRef.current && seq === seqRef.current) setUnfiledLoading(false);
    }
  }, []);

  useEffect(() => {
    if (editable) refreshUnfiled();
  }, [editable, refreshUnfiled]);

  const reloadReport = useCallback(async () => {
    const seq = ++reportSeqRef.current;
    try {
      const res = await fetch(`/api/reports/${report.id}`);
      const data = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== reportSeqRef.current) return;
      if (res.ok && data?.report) {
        setReport(toDetailData(data.report));
      }
    } catch {
      // best-effort refresh; UI keeps the last known-good state
    }
  }, [report.id]);

  async function saveName() {
    const trimmed = name.trim();
    if (!trimmed || trimmed === report.name) {
      setName(report.name);
      return;
    }
    setSavingName(true);
    setError(null);
    try {
      const res = await fetch(`/api/reports/${report.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: trimmed }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "could not rename report");
        setName(report.name);
        return;
      }
      setReport((r) => ({ ...r, name: data.report.name }));
    } catch {
      setError("could not rename report — check your connection");
      setName(report.name);
    } finally {
      setSavingName(false);
    }
  }

  // RecategorizeControl already PATCHes and manages its own optimistic/revert state; this
  // just keeps the row's category in sync with `report` state so it's correct if anything
  // else re-renders off it.
  function handleRecategorized(receiptId: string, categoryId: string, categoryName: string) {
    setReport((r) => ({
      ...r,
      receipts: r.receipts.map((rec) => (rec.id === receiptId ? { ...rec, categoryId, categoryName } : rec)),
    }));
  }

  // EntityReassignControl already PATCHes and manages its own optimistic/revert state; this
  // just keeps the row's entity in sync with `report` state, same as handleRecategorized.
  function handleReassigned(receiptId: string, entityId: string, entityName: string) {
    setReport((r) => ({
      ...r,
      receipts: r.receipts.map((rec) => (rec.id === receiptId ? { ...rec, entityId, entityName } : rec)),
    }));
  }

  async function removeReceipt(receiptId: string) {
    setRemovingId(receiptId);
    setError(null);
    try {
      const res = await fetch(`/api/reports/${report.id}/receipts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ remove: [receiptId] }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "could not remove receipt");
        return;
      }
      await reloadReport();
      refreshUnfiled();
    } catch {
      setError("could not remove receipt — check your connection");
    } finally {
      setRemovingId(null);
    }
  }

  function toggleSelected(id: string) {
    setSelected((s) => {
      const next = new Set(s);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  // Shared by both add paths: the checkbox-driven "Unassigned receipts" selection and the
  // per-trip "Add trip" button (Plan 22 two-tier builder). POSTs { add: ids } to the one
  // add mechanism (POST /api/reports/[id]/receipts), then refreshes the report + unfiled
  // list and clears the checkbox selection either way.
  async function addReceiptIds(ids: string[]) {
    if (ids.length === 0) return;
    setAdding(true);
    setError(null);
    try {
      const res = await fetch(`/api/reports/${report.id}/receipts`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ add: ids }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "could not add receipts");
        return;
      }
      setSelected(new Set());
      await reloadReport();
      refreshUnfiled();
    } catch {
      setError("could not add receipts — check your connection");
    } finally {
      setAdding(false);
    }
  }

  async function addSelected() {
    if (selected.size === 0) return;
    await addReceiptIds(Array.from(selected));
  }

  async function addTrip(ids: string[]) {
    await addReceiptIds(ids);
  }

  async function submit() {
    setSubmitting(true);
    setSubmitError(null);
    setShowSubmitIssues(false);
    try {
      const res = await fetch(`/api/reports/${report.id}/submit`, { method: "POST" });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setSubmitError(data?.error ?? "could not submit report");
        setShowSubmitIssues(true);
        return;
      }
      await reloadReport();
    } catch {
      setSubmitError("could not submit report — check your connection");
    } finally {
      setSubmitting(false);
    }
  }

  async function reopen() {
    setReopening(true);
    setError(null);
    try {
      const res = await fetch(`/api/reports/${report.id}/reopen`, { method: "POST" });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "could not reopen report");
        return;
      }
      await reloadReport();
    } catch {
      setError("could not reopen report — check your connection");
    } finally {
      setReopening(false);
    }
  }

  async function deleteReport() {
    if (
      !window.confirm(
        "Delete this report? Receipts return to your unfiled queue; the report itself is permanently removed."
      )
    ) {
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      const res = await fetch(`/api/reports/${report.id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(data?.error ?? "could not delete report");
        return;
      }
      router.push("/reports");
    } catch {
      setError("could not delete report — check your connection");
    } finally {
      setDeleting(false);
    }
  }

  const total = report.receipts.reduce((sum, r) => sum + Number(r.homeAmount ?? r.total ?? 0), 0);

  function groupSubtotal(receipts: { total: string | number | null; currency: string | null; homeAmount: string | number | null }[]): number {
    return receipts.reduce((sum, r) => sum + Number(r.homeAmount ?? r.total ?? 0), 0);
  }

  function renderReceiptRow(r: ReportReceipt) {
    const missingReason = !hasReason(r);
    const missingCategory = !hasCategory(r);
    return (
      <tr
        key={r.id}
        className={`border-t border-line ${
          showSubmitIssues && (missingReason || missingCategory) ? "bg-red-50 text-red-900" : ""
        }`}
      >
        <td className="py-2">
          {props.canOpenReceipts ? (
            <Link href={`/receipts/${r.id}`} className="text-brand-link hover:underline">
              {r.merchant ?? "Unknown merchant"}
            </Link>
          ) : (
            <span>{r.merchant ?? "Unknown merchant"}</span>
          )}
        </td>
        <td className="py-2">{r.purchaseDate ? new Date(r.purchaseDate).toLocaleDateString("en-CA") : "—"}</td>
        <td className="py-2">{rowTotal(r)}</td>
        <td className="py-2">
          {missingReason ? (
            <span className={showSubmitIssues ? "font-medium text-red-700" : "text-ink-3"}>Missing</span>
          ) : (
            <span className="text-status-success">✓</span>
          )}
        </td>
        <td className="py-2">
          {recategorizeable ? (
            <RecategorizeControl
              receiptId={r.id}
              categoryId={r.categoryId}
              categoryName={r.categoryName}
              categories={props.categories}
              reportExported={report.postExport}
              onRecategorized={({ categoryId, categoryName }) => handleRecategorized(r.id, categoryId, categoryName)}
            />
          ) : missingCategory ? (
            <span className={showSubmitIssues ? "font-medium text-red-700" : "text-ink-3"}>Missing</span>
          ) : (
            <span className="text-status-success">✓</span>
          )}
        </td>
        <td className="py-2">
          {props.canReassignEntity ? (
            <EntityReassignControl
              receiptId={r.id}
              entityId={r.entityId}
              entityName={r.entityName}
              entities={props.entities}
              reportExported={report.postExport}
              onReassigned={({ entityId, entityName }) => handleReassigned(r.id, entityId, entityName)}
            />
          ) : (
            <span>{r.entityName}</span>
          )}
        </td>
        {editable && (
          <td className="py-2 text-right">
            <button
              type="button"
              disabled={removingId === r.id}
              onClick={() => removeReceipt(r.id)}
              className="text-sm text-status-danger hover:underline"
            >
              {removingId === r.id ? "Removing…" : "Remove"}
            </button>
          </td>
        )}
      </tr>
    );
  }

  // Grouped-by-trip display (Plan 22): group report.receipts by tripId — not label, which
  // can collide across email domains while ids can't — label-asc, "No trip" last. When no
  // receipt on the report is tripped at all (trippedGroups is empty), fall back to a single
  // ungrouped section — same table as before this feature — rather than showing a lone "No
  // trip" heading over everything.
  const byTripId = new Map<string, { label: string; receipts: ReportReceipt[] }>();
  const noTripReceipts: ReportReceipt[] = [];
  for (const r of report.receipts) {
    if (r.tripId === null) {
      noTripReceipts.push(r);
    } else {
      const group = byTripId.get(r.tripId);
      if (group) group.receipts.push(r);
      else byTripId.set(r.tripId, { label: r.tripLabel ?? "", receipts: [r] });
    }
  }
  const trippedGroups = [...byTripId.entries()]
    .sort((a, b) => a[1].label.localeCompare(b[1].label))
    .map(([tripId, g]) => ({ tripId, label: g.label, receipts: g.receipts }));
  const isGrouped = trippedGroups.length > 0;

  // Two-tier builder (Plan 22): only SCANNED unfiled receipts ever count/add (`unfiled` is
  // already SCANNED-only per refreshUnfiled's filter, but re-asserted here defensively).
  // Receipts tagged with a trip that isn't in `props.trips` (a legacy/foreign trip) fall
  // through to `looseUnfiled` and are added individually via the checkbox path, since that
  // trip has no row of its own to file them through.
  const tripById = new Map(props.trips.map((t) => [t.id, t]));
  const scannedUnfiled = unfiled.filter((u) => u.scanStatus === "SCANNED");
  const tripGroups = [
    ...scannedUnfiled.reduce((m, u) => {
      if (u.tripId && tripById.has(u.tripId)) m.set(u.tripId, [...(m.get(u.tripId) ?? []), u]);
      return m;
    }, new Map<string, UnfiledReceipt[]>()),
  ];
  const looseUnfiled = unfiled.filter((u) => !(u.tripId && tripById.has(u.tripId)));

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-4">
        {editable ? (
          <input
            className="flex-1 rounded border border-line bg-card p-2 text-xl font-semibold text-ink-1"
            value={name}
            disabled={savingName}
            onChange={(e) => setName(e.target.value)}
            onBlur={saveName}
            onKeyDown={(e) => {
              if (e.key === "Enter") (e.target as HTMLInputElement).blur();
            }}
          />
        ) : (
          <h1 className="text-2xl font-semibold">{report.name}</h1>
        )}
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[report.status]}`}>
          {report.status}
        </span>
        {report.paidAt && (
          <span className="shrink-0 rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-800">
            PAID {new Date(report.paidAt).toLocaleDateString("en-CA")}
            {report.paidByName ? ` · ${report.paidByName}` : ""}
          </span>
        )}
      </div>

      <p className="text-sm text-ink-2">
        Owner: {report.owner.displayName} ({report.owner.email})
      </p>

      {report.pendingSecond && (
        <p className="rounded-xl bg-brand-surface p-3 text-sm text-brand">
          First approved by {report.firstApprovedByName ?? "an approver"} — awaiting second approval.
        </p>
      )}

      {report.status === "REJECTED" && (
        <div className="rounded-xl bg-red-50 p-4 text-sm text-red-800">
          <p className="font-medium">This report was rejected.</p>
          {report.approverComment && <p className="mt-1">{report.approverComment}</p>}
          {isOwner && (
            <button
              type="button"
              disabled={reopening}
              onClick={reopen}
              className="mt-3 rounded bg-red-600 px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
            >
              {reopening ? "Reopening…" : "Reopen and fix"}
            </button>
          )}
        </div>
      )}

      {error && <p className="rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      <section className="rounded-xl bg-card p-4 shadow-sm">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-ink-1">Receipts</h2>
          <span className="text-sm text-ink-2">{formatMoney(total, "CAD")}</span>
        </div>
        {report.receipts.length === 0 ? (
          <p className="mt-3 text-sm text-ink-3">No receipts on this report yet.</p>
        ) : (
          <table className="mt-3 w-full text-left text-sm">
            <thead>
              <tr className="text-xs uppercase text-ink-3">
                <th className="pb-2">Merchant</th>
                <th className="pb-2">Date</th>
                <th className="pb-2">Total</th>
                <th className="pb-2">Reason</th>
                <th className="pb-2">Category</th>
                <th className="pb-2">Entity</th>
                {editable && <th className="pb-2"></th>}
              </tr>
            </thead>
            {isGrouped ? (
              <>
                {trippedGroups.map((g) => (
                  <tbody key={g.tripId}>
                    <tr className="border-t border-line bg-inset">
                      <td colSpan={editable ? 7 : 6} className="py-2 text-xs font-semibold uppercase text-ink-2">
                        {g.label} · {formatMoney(groupSubtotal(g.receipts), "CAD")}
                      </td>
                    </tr>
                    {g.receipts.map(renderReceiptRow)}
                  </tbody>
                ))}
                {noTripReceipts.length > 0 && (
                  <tbody>
                    <tr className="border-t border-line bg-inset">
                      <td colSpan={editable ? 7 : 6} className="py-2 text-xs font-semibold uppercase text-ink-2">
                        No trip · {formatMoney(groupSubtotal(noTripReceipts), "CAD")}
                      </td>
                    </tr>
                    {noTripReceipts.map(renderReceiptRow)}
                  </tbody>
                )}
              </>
            ) : (
              <tbody>{report.receipts.map(renderReceiptRow)}</tbody>
            )}
          </table>
        )}
      </section>

      {editable && (
        <section className="rounded-xl bg-card p-4 shadow-sm">
          <h2 className="text-sm font-semibold text-ink-1">Add receipts</h2>
          {unfiledError && <p className="mt-2 text-sm text-status-danger">{unfiledError}</p>}
          {unfiledLoading ? (
            <p className="mt-2 text-sm text-ink-3">Loading…</p>
          ) : unfiled.length === 0 ? (
            <p className="mt-2 text-sm text-ink-3">No unfiled scanned receipts.</p>
          ) : (
            <>
              {tripGroups.length > 0 && (
                <div className="mt-3 space-y-2">
                  <h3 className="text-xs font-semibold uppercase text-ink-2">Trips</h3>
                  {tripGroups.map(([tripId, receipts]) => {
                    const trip = tripById.get(tripId)!;
                    return (
                      <div
                        key={tripId}
                        className="flex flex-wrap items-center gap-2 rounded border border-line p-2 text-sm"
                      >
                        <span className="flex-1">{trip.label}</span>
                        <span className="text-ink-3">
                          {receipts.length} receipt{receipts.length === 1 ? "" : "s"}
                        </span>
                        <span className="text-ink-3">{formatMoney(groupSubtotal(receipts), "CAD")}</span>
                        <button
                          type="button"
                          disabled={adding}
                          onClick={() => addTrip(receipts.map((u) => u.id))}
                          className="rounded bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
                        >
                          {adding ? "Adding…" : "Add trip"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {looseUnfiled.length > 0 && (
                <div className="mt-4 space-y-2">
                  <h3 className="text-xs font-semibold uppercase text-ink-2">Unassigned receipts</h3>
                  {looseUnfiled.map((u) => (
                    <label key={u.id} className="flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={selected.has(u.id)} onChange={() => toggleSelected(u.id)} />
                      <span className="flex-1">{u.merchant ?? "Unknown merchant"}</span>
                      <span className="text-ink-3">
                        {u.purchaseDate ? new Date(u.purchaseDate).toLocaleDateString("en-CA") : "—"}
                      </span>
                      <span className="text-ink-3">{rowTotal(u)}</span>
                    </label>
                  ))}
                  <button
                    type="button"
                    disabled={adding || selected.size === 0}
                    onClick={addSelected}
                    className="mt-3 rounded bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
                  >
                    {adding ? "Adding…" : `Add ${selected.size} receipt${selected.size === 1 ? "" : "s"}`}
                  </button>
                </div>
              )}
            </>
          )}
        </section>
      )}

      {editable && (
        <div>
          {submitError && <p className="mb-2 rounded bg-red-50 p-2 text-sm text-red-700">{submitError}</p>}
          <div className="flex items-center gap-3">
            <button
              type="button"
              disabled={submitting}
              onClick={submit}
              className="rounded bg-brand px-4 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
            >
              {submitting ? "Submitting…" : "Submit for approval"}
            </button>
          </div>
        </div>
      )}

      {deletable && (
        <div>
          <button
            type="button"
            disabled={deleting}
            onClick={deleteReport}
            className="rounded px-4 py-2 text-sm font-medium text-status-danger hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
          >
            {deleting ? "Deleting…" : "Delete report"}
          </button>
        </div>
      )}
    </div>
  );
}
