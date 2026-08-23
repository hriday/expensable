"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatMoney } from "@/lib/format";
import { StatTile } from "@/components/finance/StatTile";

export type AuditReportRow = {
  id: string;
  name: string;
  owner: { displayName: string; email: string };
  status: string;
  totalCad: string;
  receiptCount: number;
  decidedAt: string;
  approverName: string | null;
  sageExportedAt: string | null;
  paidAt: string | null;
  paidByName: string | null;
};

export type AuditYearData = {
  summary: {
    reportCount: number;
    byStatus: Record<string, number>;
    totalCad: string;
    itc: { gstHst: string; qst: string; total: string };
  };
  reports: AuditReportRow[];
};

function fmtDate(iso: string | null): string {
  return iso ? iso.slice(0, 10) : "—";
}

const STATUS_STYLES: Record<string, string> = {
  APPROVED: "bg-green-100 text-green-800",
  REJECTED: "bg-red-100 text-red-800",
};

export function AuditYear({
  years,
  initialYear,
  initialData,
}: {
  years: number[];
  initialYear: number;
  initialData: AuditYearData;
}) {
  const [year, setYear] = useState(initialYear);
  const [data, setData] = useState<AuditYearData>(initialData);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  // The initial SSR-fetched data already matches `initialYear`, so skip the redundant
  // client fetch on first mount (same pattern as PersonView/ItcReport).
  const skippedFirstFetch = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async (y: number) => {
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const res = await fetch(`/api/audit/year?year=${y}`);
      const json = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (!res.ok || json === null) {
        setError(json?.error ?? "Failed to load audit year");
        return;
      }
      setError(null);
      setData(json);
    } catch {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setError("Failed to load audit year — check your connection");
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!skippedFirstFetch.current) {
      skippedFirstFetch.current = true;
      return;
    }
    refresh(year);
  }, [year, refresh]);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <span className="text-ink-3">Year</span>
          <select
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            className="rounded border border-line bg-card p-2 text-sm text-ink-1"
          >
            {years.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </label>
        {loading && <span className="text-sm text-ink-3">Loading…</span>}
      </div>

      {error && <p className="mb-4 text-sm text-status-danger">{error}</p>}

      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3 lg:grid-cols-6">
        <StatTile label="Decided reports" value={String(data.summary.reportCount)} />
        <StatTile label="Approved" value={String(data.summary.byStatus.APPROVED ?? 0)} />
        <StatTile label="Rejected" value={String(data.summary.byStatus.REJECTED ?? 0)} />
        <StatTile label="Total CAD" value={formatMoney(data.summary.totalCad, "CAD")} />
        <StatTile label="ITC — GST/HST + QST" value={formatMoney(data.summary.itc.total, "CAD")} />
        <StatTile label="ITC — GST/HST" value={formatMoney(data.summary.itc.gstHst, "CAD")} />
      </div>

      {data.reports.length === 0 ? (
        <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">No decided reports in {year}.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl bg-card shadow-sm">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b border-line text-left text-ink-3">
                <th className="p-3">Report</th>
                <th className="p-3">Owner</th>
                <th className="p-3">Status</th>
                <th className="p-3 text-right">Receipts</th>
                <th className="p-3 text-right">CAD Amount</th>
                <th className="p-3">Decided</th>
                <th className="p-3">Approver</th>
                <th className="p-3">Sage exported</th>
                <th className="p-3">Paid</th>
                <th className="p-3">Paid by</th>
              </tr>
            </thead>
            <tbody>
              {data.reports.map((r) => (
                <tr key={r.id} className="border-b border-line">
                  <td className="p-3">
                    <Link href={`/audit/${r.id}`} className="text-brand-link hover:underline">
                      {r.name}
                    </Link>
                  </td>
                  <td className="p-3">
                    {r.owner.displayName}
                    <span className="block text-xs text-ink-3">{r.owner.email}</span>
                  </td>
                  <td className="p-3">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[r.status] ?? "bg-inset text-ink-2"}`}>
                      {r.status}
                    </span>
                  </td>
                  <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                    {r.receiptCount}
                  </td>
                  <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                    {formatMoney(r.totalCad, "CAD")}
                  </td>
                  <td className="p-3">{fmtDate(r.decidedAt)}</td>
                  <td className="p-3">{r.approverName ?? "—"}</td>
                  <td className="p-3">{fmtDate(r.sageExportedAt)}</td>
                  <td className="p-3">{fmtDate(r.paidAt)}</td>
                  <td className="p-3">{r.paidByName ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
