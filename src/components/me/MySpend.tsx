"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatMoney } from "@/lib/format";
import { computeYtdRange, type SpendRow } from "@/lib/finance-chart";
import { StatTile } from "@/components/finance/StatTile";
import { SpendBarChart } from "@/components/finance/SpendBarChart";
import { TrendChart } from "@/components/finance/TrendChart";
import { PeriodPicker } from "@/components/finance/PeriodPicker";

type Summary = { total: number; count: number; taxTotal: number; reclaimableTotal: number };
type CategoryRow = { categoryId: string | null; name: string; total: number; count: number };
type MerchantRow = { merchant: string; total: number; count: number };
type TrendRow = { period: string; total: number };
type Unfiled = { count: number; total: number };
type RecentReceipt = {
  id: string;
  merchant: string;
  purchaseDate: string | null;
  createdAt: string;
  amountCad: number;
  currency: string;
  categoryName: string | null;
};

type SummaryResponse = {
  summary: Summary;
  byCategory: CategoryRow[];
  byMerchant: MerchantRow[];
  trend: TrendRow[];
  unfiled: Unfiled;
  recentReceipts: RecentReceipt[];
};

const EMPTY: SummaryResponse = {
  summary: { total: 0, count: 0, taxTotal: 0, reclaimableTotal: 0 },
  byCategory: [],
  byMerchant: [],
  trend: [],
  unfiled: { count: 0, total: 0 },
  recentReceipts: [],
};

/**
 * Personal spend dashboard (Plan 19, user: "there is value in showing a regular user the
 * reports and graphs of their individual expenses"). Mirrors FinanceDashboard.tsx's
 * composition exactly (PeriodPicker -> GET a summary endpoint with from/to -> stat tiles +
 * two SpendBarCharts + a TrendChart, all reused as-is) with two additions specific to this
 * page: an "Unfiled / draft" tile (so a user understands why these charts may differ from
 * their receipt list — only SUBMITTED/APPROVED receipts count as "spend" here) and a
 * recent-receipts list linking straight to each receipt (the owner always has access).
 *
 * Initial range is YTD (`computeYtdRange`, the plan's specified default), NOT
 * PeriodPicker's own internal "This month" default highlight — a cosmetic mismatch on first
 * paint only (PeriodPicker is reused unmodified/as-is, per the plan, so its initial
 * highlighted button can't be parameterized), resolved the instant the user picks any
 * preset.
 */
export function MySpend() {
  const [range, setRange] = useState(() => computeYtdRange());
  const [data, setData] = useState<SummaryResponse>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Seq-guard against out-of-order responses (a slow first fetch resolving after a faster
  // second one) — same pattern as FinanceDashboard/ReceiptList's refresh().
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
      const res = await fetch(`/api/me/summary?${params.toString()}`);
      const json = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (!res.ok || json === null) {
        setError(json?.error ?? "Failed to load your spend summary");
        return;
      }
      setError(null);
      setData(json);
    } catch {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setError("Failed to load your spend summary — check your connection");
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
  const topCategoryName = data.byCategory[0]?.name ?? "—";

  return (
    <div>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <PeriodPicker onChange={setRange} />
        {/* Always-accurate window label (Plan 19 review ruling): PeriodPicker's internal
            first-paint highlight ("This month") can't reflect this page's YTD default
            without modifying the shared component — this label states the real window
            regardless of which preset button appears highlighted. */}
        <span className="text-sm text-ink-3">
          Showing {range.from} – {range.to}
        </span>
      </div>

      {error && <p className="mb-4 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      <div className="mb-6 grid grid-cols-2 gap-4 sm:grid-cols-4">
        <StatTile label="Total spend" value={formatMoney(data.summary.total, "CAD")} />
        <StatTile label="Receipts" value={String(data.summary.count)} />
        <StatTile label="Top category" value={topCategoryName} />
        <StatTile
          label="Unfiled / draft"
          value={data.unfiled.count === 0 ? "None" : `${formatMoney(data.unfiled.total, "CAD")} (${data.unfiled.count})`}
        />
      </div>

      {data.unfiled.count > 0 && (
        <p className="mb-6 rounded-xl bg-inset p-3 text-sm text-ink-2">
          You have {data.unfiled.count} receipt{data.unfiled.count === 1 ? "" : "s"} totalling{" "}
          {formatMoney(data.unfiled.total, "CAD")} in this period that {data.unfiled.count === 1 ? "isn't" : "aren't"} yet on
          a submitted report — that&apos;s why the charts below may not match your full receipt list.{" "}
          <Link href="/" className="font-medium text-brand-link hover:underline">
            Review your expenses
          </Link>
          .
        </p>
      )}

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

      <section className="mt-6">
        <h2 className="mb-2 text-sm font-medium text-ink-2">Recent receipts</h2>
        {data.recentReceipts.length === 0 ? (
          <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">No receipts yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl bg-card shadow-sm">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-line text-left text-ink-3">
                  <th className="p-3">Merchant</th>
                  <th className="p-3">Category</th>
                  <th className="p-3">Date</th>
                  <th className="p-3 text-right">Amount</th>
                </tr>
              </thead>
              <tbody>
                {data.recentReceipts.map((r) => (
                  <tr key={r.id} className="border-b border-line">
                    <td className="p-3">
                      <Link href={`/receipts/${r.id}`} className="text-brand-link hover:underline">
                        {r.merchant}
                      </Link>
                    </td>
                    <td className="p-3 text-ink-2">{r.categoryName ?? "—"}</td>
                    <td className="p-3 text-ink-2">{(r.purchaseDate ?? r.createdAt).slice(0, 10)}</td>
                    <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                      {formatMoney(r.amountCad, "CAD")}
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
