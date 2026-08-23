"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatMoney } from "@/lib/format";
import { computePeriodRange, type SpendRow } from "@/lib/finance-chart";
import { StatTile } from "@/components/finance/StatTile";
import { SpendBarChart } from "@/components/finance/SpendBarChart";
import { TrendChart } from "@/components/finance/TrendChart";
import { PeriodPicker } from "@/components/finance/PeriodPicker";

type Summary = { total: number; count: number; taxTotal: number; reclaimableTotal: number };
type CategoryRow = { name: string; total: number; count: number };
type MerchantRow = { merchant: string; total: number; count: number };
type TrendRow = { period: string; total: number };

type SummaryResponse = {
  summary: Summary;
  byCategory: CategoryRow[];
  byMerchant: MerchantRow[];
  trend: TrendRow[];
};

const EMPTY: SummaryResponse = {
  summary: { total: 0, count: 0, taxTotal: 0, reclaimableTotal: 0 },
  byCategory: [],
  byMerchant: [],
  trend: [],
};

export function FinanceDashboard() {
  const [range, setRange] = useState(() => computePeriodRange("this-month"));
  const [data, setData] = useState<SummaryResponse>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Seq-guard against out-of-order responses (a slow first fetch resolving after a faster
  // second one) — same pattern as ReceiptList's refresh().
  const seqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async (r: { from: string; to: string }) => {
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const params = new URLSearchParams({ from: r.from, to: r.to });
      const res = await fetch(`/api/finance/summary?${params.toString()}`);
      const json = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (!res.ok || json === null) {
        setError(json?.error ?? "Failed to load finance summary");
        return;
      }
      setError(null);
      setData(json);
    } catch {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setError("Failed to load finance summary — check your connection");
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh(range);
  }, [range, refresh]);

  const categoryRows: SpendRow[] = data.byCategory.map((c) => ({ label: c.name, total: c.total, count: c.count }));
  const merchantRows: SpendRow[] = data.byMerchant.map((m) => ({ label: m.merchant, total: m.total, count: m.count }));
  const periodIsEmpty = !loading && data.summary.count === 0;

  return (
    <div>
      <div className="no-print mb-6 flex flex-wrap items-center justify-between gap-3">
        <PeriodPicker onChange={setRange} />
        <div className="flex flex-wrap items-center gap-4 text-sm">
          <Link href="/finance/query" className="text-brand-link hover:underline">
            Query
          </Link>
          <Link href="/finance/itc" className="text-brand-link hover:underline">
            ITC
          </Link>
          <Link href="/finance/sage" className="text-brand-link hover:underline">
            Sage export
          </Link>
          <Link href="/finance/banking" className="text-brand-link hover:underline">
            Banking
          </Link>
          <Link href="/finance/archives" className="text-brand-link hover:underline">
            Archives
          </Link>
          <Link href="/admin/categories" className="text-brand-link hover:underline">
            Categories
          </Link>
          {/* H2 fix (Plan 23 batch 5): this page no longer holds approval-threshold rules
              (moved to Admin → Settings, ADMIN-only) — it's Sage export settings only now. */}
          <Link href="/finance/rules" className="text-brand-link hover:underline">
            Sage export settings
          </Link>
          <button
            type="button"
            onClick={() => window.print()}
            className="rounded bg-brand px-3 py-1.5 font-medium text-brand-foreground hover:opacity-90"
          >
            Print report
          </button>
        </div>
      </div>

      {error && <p className="mb-4 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      <div className="mb-6 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <StatTile label="Total spend" value={formatMoney(data.summary.total, "CAD")} />
        <StatTile label="Receipts" value={String(data.summary.count)} />
        <StatTile label="Tax paid" value={formatMoney(data.summary.taxTotal, "CAD")} />
        <StatTile label="Reclaimable ITCs" value={formatMoney(data.summary.reclaimableTotal, "CAD")} />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {periodIsEmpty ? (
          <p className="chart-card rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm lg:col-span-2">
            No submitted expenses in this period yet.
          </p>
        ) : (
          <>
            <SpendBarChart title="Spend by category" rows={categoryRows} />
            <SpendBarChart title="Top merchants" rows={merchantRows} />
          </>
        )}
        <div className="lg:col-span-2">
          <TrendChart data={data.trend} />
        </div>
      </div>
    </div>
  );
}
