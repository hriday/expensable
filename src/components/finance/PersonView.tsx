"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatMoney } from "@/lib/format";
import { computePeriodRange, computeYtdRange, computeTrailingMonthsRange } from "@/lib/finance-chart";
import { StatTile } from "@/components/finance/StatTile";

export type ReportRow = {
  id: string;
  name: string;
  status: string;
  totalCad: string;
  receiptCount: number;
  decidedAt: string | null;
  sageExportedAt: string | null;
  paidAt: string | null;
  paidByName: string | null;
};

export type PersonOverview = {
  user: { id: string; displayName: string; email: string; managerName: string | null };
  unpaid: ReportRow[];
  paid: ReportRow[];
  owedTotal: string;
  spendByCategory: Array<{ categoryName: string; totalCad: string; receiptCount: number }>;
};

type PresetKey = "last-month" | "last-3-months" | "ytd";

const PRESETS: { key: PresetKey; label: string }[] = [
  { key: "last-month", label: "Last month" },
  { key: "last-3-months", label: "Last 3 months" },
  { key: "ytd", label: "YTD" },
];

function presetRange(key: PresetKey): { from: string; to: string } {
  switch (key) {
    case "last-month":
      return computePeriodRange("last-month");
    case "last-3-months":
      return computeTrailingMonthsRange(3);
    case "ytd":
      return computeYtdRange();
  }
}

function fmtDate(iso: string | null): string {
  return iso ? iso.slice(0, 10) : "—";
}

export function PersonView({
  personId,
  initialOverview,
  initialRange,
}: {
  personId: string;
  initialOverview: PersonOverview;
  initialRange: { from: string; to: string };
}) {
  const [range, setRange] = useState(initialRange);
  const [activePreset, setActivePreset] = useState<PresetKey | null>("ytd");
  const [overview, setOverview] = useState<PersonOverview>(initialOverview);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  // The initial SSR-fetched overview already matches `initialRange` (both computed from the
  // same server-side YTD default), so skip the redundant client fetch on first mount.
  const skippedFirstFetch = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(
    async (r: { from: string; to: string }) => {
      const seq = ++seqRef.current;
      setLoading(true);
      try {
        const params = new URLSearchParams({ from: r.from, to: r.to });
        const res = await fetch(`/api/finance/people/${personId}?${params.toString()}`);
        const json = await res.json().catch(() => null);
        if (!mountedRef.current || seq !== seqRef.current) return;
        if (!res.ok || json === null) {
          setError(json?.error ?? "Failed to load person overview");
          return;
        }
        setError(null);
        setOverview(json);
      } catch {
        if (!mountedRef.current || seq !== seqRef.current) return;
        setError("Failed to load person overview — check your connection");
      } finally {
        if (mountedRef.current && seq === seqRef.current) setLoading(false);
      }
    },
    [personId]
  );

  useEffect(() => {
    if (!skippedFirstFetch.current) {
      skippedFirstFetch.current = true;
      return;
    }
    refresh(range);
  }, [range, refresh]);

  function selectPreset(key: PresetKey) {
    setActivePreset(key);
    setRange(presetRange(key));
  }

  const chipClass = (active: boolean) =>
    `rounded px-3 py-1.5 text-sm font-medium ${
      active ? "bg-brand text-brand-foreground" : "border border-line bg-card text-ink-2 hover:bg-inset"
    }`;

  const exportHref = `/api/finance/export?${new URLSearchParams({ personId, from: range.from, to: range.to }).toString()}`;

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-ink-1">{overview.user.displayName}</h1>
          <p className="text-sm text-ink-3">
            {overview.user.email}
            {overview.user.managerName ? ` · reports to ${overview.user.managerName}` : ""}
          </p>
        </div>
        <a
          href={exportHref}
          className="no-print rounded bg-brand px-3 py-2 text-sm font-medium text-brand-foreground hover:opacity-90"
        >
          Export CSV
        </a>
      </div>

      <div className="no-print mb-4 flex flex-wrap items-center gap-2">
        {PRESETS.map((p) => (
          <button key={p.key} type="button" onClick={() => selectPreset(p.key)} className={chipClass(activePreset === p.key)}>
            {p.label}
          </button>
        ))}
        <span className="text-sm text-ink-3">
          {range.from} to {range.to}
        </span>
        {loading && <span className="text-sm text-ink-3">Loading…</span>}
      </div>

      {error && <p className="mb-4 text-sm text-status-danger">{error}</p>}

      <div className="mb-6 grid grid-cols-1 gap-4 sm:grid-cols-3">
        <StatTile label="Owed (unpaid, all time)" value={formatMoney(overview.owedTotal, "CAD")} />
        <StatTile label="Unpaid reports" value={String(overview.unpaid.length)} />
        <StatTile label="Paid reports (in range)" value={String(overview.paid.length)} />
      </div>

      <section className="mb-6">
        <h2 className="mb-2 text-lg font-semibold text-ink-1">Unpaid — money owed</h2>
        <p className="mb-2 text-xs text-ink-3">
          Approved reports not yet marked paid. Not affected by the date range above — money owed is owed regardless
          of the reporting window.
        </p>
        <ReportTable rows={overview.unpaid} showPaidColumns={false} emptyLabel="Nothing owed right now." />
      </section>

      <section className="mb-6">
        <h2 className="mb-2 text-lg font-semibold text-ink-1">Paid</h2>
        <ReportTable rows={overview.paid} showPaidColumns emptyLabel="No paid reports in this range." />
      </section>

      <section>
        <h2 className="mb-2 text-lg font-semibold text-ink-1">Spend by category (in range)</h2>
        {overview.spendByCategory.length === 0 ? (
          <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">No spend in this range.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl bg-card shadow-sm">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-line text-left text-ink-3">
                  <th className="p-3">Category</th>
                  <th className="p-3 text-right">Receipts</th>
                  <th className="p-3 text-right">CAD Amount</th>
                </tr>
              </thead>
              <tbody>
                {overview.spendByCategory.map((c) => (
                  <tr key={c.categoryName} className="border-b border-line">
                    <td className="p-3">{c.categoryName}</td>
                    <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                      {c.receiptCount}
                    </td>
                    <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                      {formatMoney(c.totalCad, "CAD")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function ReportTable({ rows, showPaidColumns, emptyLabel }: { rows: ReportRow[]; showPaidColumns: boolean; emptyLabel: string }) {
  if (rows.length === 0) {
    return <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">{emptyLabel}</p>;
  }

  return (
    <div className="overflow-x-auto rounded-xl bg-card shadow-sm">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-b border-line text-left text-ink-3">
            <th className="p-3">Report</th>
            <th className="p-3">Status</th>
            <th className="p-3 text-right">Receipts</th>
            <th className="p-3 text-right">CAD Amount</th>
            <th className="p-3">Decided</th>
            <th className="p-3">Sage exported</th>
            {showPaidColumns && <th className="p-3">Paid</th>}
            {showPaidColumns && <th className="p-3">Paid by</th>}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id} className="border-b border-line">
              <td className="p-3">
                <Link href={`/reports/${r.id}`} className="text-brand-link hover:underline">
                  {r.name}
                </Link>
              </td>
              <td className="p-3">{r.status}</td>
              <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                {r.receiptCount}
              </td>
              <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                {formatMoney(r.totalCad, "CAD")}
              </td>
              <td className="p-3">{fmtDate(r.decidedAt)}</td>
              <td className="p-3">{fmtDate(r.sageExportedAt)}</td>
              {showPaidColumns && <td className="p-3">{fmtDate(r.paidAt)}</td>}
              {showPaidColumns && <td className="p-3">{r.paidByName ?? "—"}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
