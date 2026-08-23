"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatMoney } from "@/lib/format";
import { ReceiptUpload } from "@/components/ReceiptUpload";

const POLL_MS = 2500;

type ReceiptRow = {
  id: string;
  scanStatus: "PENDING" | "SCANNED" | "FAILED";
  merchant: string | null;
  merchantNormalized: string | null;
  total: string | number | null;
  currency: string | null;
  homeAmount: string | number | null;
  purchaseDate: string | null;
  taxWarnings: unknown[] | null;
  category: { name: string } | null;
  tripLabel: string | null;
};

const STATUS_STYLES: Record<ReceiptRow["scanStatus"], string> = {
  PENDING: "bg-amber-100 text-amber-800 animate-pulse",
  SCANNED: "bg-green-100 text-green-800",
  FAILED: "bg-red-100 text-red-800",
};

function StatusBadge({ status }: { status: ReceiptRow["scanStatus"] }) {
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[status]}`}>
      {status}
    </span>
  );
}

function ReceiptCard({
  receipt,
  filing,
  fileError,
  onFileAsReport,
  deleting,
  deleteError,
  onDelete,
}: {
  receipt: ReceiptRow;
  filing: boolean;
  fileError?: string;
  onFileAsReport: (receipt: ReceiptRow) => void;
  // Plan 15 Task 1: every receipt in this list is already unfiled (this component only ever
  // fetches ?unfiled=1) and the caller's own — no separate owner/filed gating needed here,
  // unlike ReceiptEditor's canDelete prop.
  deleting: boolean;
  deleteError?: string;
  onDelete: (receipt: ReceiptRow) => void;
}) {
  const hasWarnings = Array.isArray(receipt.taxWarnings) && receipt.taxWarnings.length > 0;
  const title = receipt.merchant ?? (receipt.scanStatus === "PENDING" ? "Scanning…" : "Unknown merchant");
  return (
    <div className="rounded-xl bg-card p-4 shadow-sm transition-shadow hover:shadow-md">
      <Link href={`/receipts/${receipt.id}`} className="block">
        <div className="flex items-start justify-between gap-2">
          <span className="font-medium text-ink-1">{title}</span>
          <div className="flex items-center gap-1.5">
            {hasWarnings && (
              <span title="Tax warnings" aria-label="Tax warnings" className="text-amber-500">
                ⚠️
              </span>
            )}
            <StatusBadge status={receipt.scanStatus} />
          </div>
        </div>
        <div className="mt-2 text-sm text-ink-2">
          {receipt.total != null && receipt.currency ? (
            <p>{formatMoney(receipt.total, receipt.currency)}</p>
          ) : (
            <p className="text-ink-3">—</p>
          )}
          {receipt.homeAmount != null && receipt.currency !== "CAD" && (
            <p className="text-xs text-ink-3">{formatMoney(receipt.homeAmount, "CAD")}</p>
          )}
        </div>
        <div className="mt-2 flex items-center justify-between text-xs text-ink-3">
          <span>{receipt.purchaseDate ? new Date(receipt.purchaseDate).toLocaleDateString("en-CA") : "—"}</span>
          <span>{receipt.category?.name ?? "Uncategorized"}</span>
        </div>
        {receipt.tripLabel && <p className="mt-1 text-xs text-ink-3">{receipt.tripLabel}</p>}
      </Link>
      {receipt.scanStatus === "SCANNED" && (
        <button
          type="button"
          disabled={filing}
          onClick={(e) => {
            e.preventDefault();
            onFileAsReport(receipt);
          }}
          className="mt-3 w-full rounded bg-brand-surface px-2 py-1.5 text-xs font-medium text-brand hover:opacity-90 disabled:opacity-50"
        >
          {filing ? "Filing…" : "Submit as report"}
        </button>
      )}
      {fileError && <p className="mt-1.5 text-xs text-status-danger">{fileError}</p>}
      <button
        type="button"
        disabled={deleting}
        onClick={(e) => {
          e.preventDefault();
          onDelete(receipt);
        }}
        className="mt-1.5 w-full rounded px-2 py-1.5 text-xs font-medium text-status-danger hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
      >
        {deleting ? "Deleting…" : "Delete"}
      </button>
      {deleteError && <p className="mt-1.5 text-xs text-status-danger">{deleteError}</p>}
    </div>
  );
}

export function ReceiptList() {
  const router = useRouter();
  const [receipts, setReceipts] = useState<ReceiptRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Per-receipt so one card's fast-path click can't disable/clear another's state.
  const [filing, setFiling] = useState<Record<string, boolean>>({});
  const [fileErrors, setFileErrors] = useState<Record<string, string>>({});
  const [deletingIds, setDeletingIds] = useState<Record<string, boolean>>({});
  const [deleteErrors, setDeleteErrors] = useState<Record<string, string>>({});
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  // Synchronous re-entrancy guard (state updates are async, so a second call
  // for the same receipt before the first re-render must still be a no-op).
  const filingIdsRef = useRef<Set<string>>(new Set());
  // Remembers the report created by a fast-path click whose add-receipt step
  // then failed, so a retry reuses it instead of creating an orphan report.
  const pendingReportRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    try {
      const res = await fetch("/api/receipts?unfiled=1");
      const data = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (!res.ok || data === null) {
        setError(data?.error ?? "Failed to load receipts");
        return;
      }
      setError(null);
      setReceipts(data.receipts);
    } catch {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setError("Failed to load receipts — check your connection");
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const hasPending = receipts.some((r) => r.scanStatus === "PENDING");

  useEffect(() => {
    if (hasPending && intervalRef.current === null) {
      intervalRef.current = setInterval(refresh, POLL_MS);
    } else if (!hasPending && intervalRef.current !== null) {
      clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    return () => {
      if (intervalRef.current !== null) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
  }, [hasPending, refresh]);

  const fileAsReport = useCallback(
    async (receipt: ReceiptRow) => {
      // No-op if this receipt is already in flight — guards against a second
      // click (or a double-invocation) landing before the disabled state
      // has re-rendered.
      if (filingIdsRef.current.has(receipt.id)) return;
      filingIdsRef.current.add(receipt.id);

      setFiling((f) => ({ ...f, [receipt.id]: true }));
      setFileErrors((f) => {
        if (!(receipt.id in f)) return f;
        const next = { ...f };
        delete next[receipt.id];
        return next;
      });

      const fail = (base: string) => {
        // Once a report has been created for this receipt, a retry will
        // reuse it (see below) rather than creating another orphan report.
        const message = pendingReportRef.current.has(receipt.id)
          ? `${base} — retrying will reuse the created report`
          : base;
        setFileErrors((f) => ({ ...f, [receipt.id]: message }));
      };

      try {
        let reportId = pendingReportRef.current.get(receipt.id);
        if (!reportId) {
          const dateLabel = receipt.purchaseDate ? receipt.purchaseDate.slice(0, 10) : "unknown date";
          const name = `${receipt.merchantNormalized ?? receipt.merchant ?? "Unknown merchant"} — ${dateLabel}`;

          const createRes = await fetch("/api/reports", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name }),
          });
          const createData = await createRes.json().catch(() => null);
          if (!mountedRef.current) return;
          if (!createRes.ok || createData === null) {
            fail(createData?.error ?? "could not create report");
            return;
          }
          const newReportId: string = createData.report.id;
          pendingReportRef.current.set(receipt.id, newReportId);
          reportId = newReportId;
        }

        const addRes = await fetch(`/api/reports/${reportId}/receipts`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ add: [receipt.id] }),
        });
        const addData = await addRes.json().catch(() => null);
        if (!mountedRef.current) return;
        if (!addRes.ok || addData === null) {
          fail(addData?.error ?? "could not add receipt to report");
          return;
        }

        pendingReportRef.current.delete(receipt.id);
        router.push(`/reports/${reportId}`);
      } catch {
        if (!mountedRef.current) return;
        fail("could not file receipt — check your connection");
      } finally {
        filingIdsRef.current.delete(receipt.id);
        if (mountedRef.current) {
          setFiling((f) => {
            const next = { ...f };
            delete next[receipt.id];
            return next;
          });
        }
      }
    },
    [router]
  );

  const deleteReceipt = useCallback(async (receipt: ReceiptRow) => {
    if (
      !window.confirm("Delete this receipt? This permanently removes it and its image — it cannot be undone.")
    ) {
      return;
    }
    setDeletingIds((d) => ({ ...d, [receipt.id]: true }));
    setDeleteErrors((d) => {
      if (!(receipt.id in d)) return d;
      const next = { ...d };
      delete next[receipt.id];
      return next;
    });
    try {
      const res = await fetch(`/api/receipts/${receipt.id}`, { method: "DELETE" });
      if (!mountedRef.current) return;
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setDeleteErrors((d) => ({ ...d, [receipt.id]: data?.error ?? "could not delete receipt" }));
        return;
      }
      setReceipts((rs) => rs.filter((r) => r.id !== receipt.id));
    } catch {
      if (!mountedRef.current) return;
      setDeleteErrors((d) => ({ ...d, [receipt.id]: "could not delete receipt — check your connection" }));
    } finally {
      if (mountedRef.current) {
        setDeletingIds((d) => {
          const next = { ...d };
          delete next[receipt.id];
          return next;
        });
      }
    }
  }, []);

  return (
    <div>
      <ReceiptUpload onUploaded={refresh} />
      {error && <p className="mt-3 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}
      <div className="mt-6">
        {loading ? (
          <p className="text-sm text-ink-3">Loading…</p>
        ) : receipts.length === 0 ? (
          <p className="text-sm text-ink-3">No unfiled receipts yet.</p>
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {receipts.map((r) => (
              <ReceiptCard
                key={r.id}
                receipt={r}
                filing={!!filing[r.id]}
                fileError={fileErrors[r.id]}
                onFileAsReport={fileAsReport}
                deleting={!!deletingIds[r.id]}
                deleteError={deleteErrors[r.id]}
                onDelete={deleteReceipt}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
