"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatMoney } from "@/lib/format";

type Period = { period: string; gstHst: number; qst: number; total: number; receiptCount: number };

function currentYear(): number {
  return new Date().getUTCFullYear();
}

// qcRegistered comes from getSettings() on the server (Global Constraints: it gates the QST
// column) — passed as a prop rather than fetched here since it doesn't change with the year
// picker.
export function ItcReport({ qcRegistered }: { qcRegistered: boolean }) {
  const [year, setYear] = useState(currentYear());
  const [periods, setPeriods] = useState<Period[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);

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
      const res = await fetch(`/api/finance/itc?year=${y}`);
      const json = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (!res.ok || json === null) {
        setError(json?.error ?? "Failed to load ITC report");
        return;
      }
      setError(null);
      setPeriods(json.periods);
    } catch {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setError("Failed to load ITC report — check your connection");
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh(year);
  }, [year, refresh]);

  const yearOptions = Array.from({ length: 6 }, (_, i) => currentYear() - i);
  const totalGstHst = periods.reduce((sum, p) => sum + p.gstHst, 0);
  const totalQst = periods.reduce((sum, p) => sum + p.qst, 0);
  const totalTotal = periods.reduce((sum, p) => sum + p.total, 0);
  const totalReceipts = periods.reduce((sum, p) => sum + p.receiptCount, 0);

  return (
    <div>
      <div className="no-print mb-4 flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-sm">
          <span className="text-ink-3">Year</span>
          <select
            value={year}
            onChange={(e) => setYear(Number(e.target.value))}
            className="rounded border border-line bg-card p-2 text-sm text-ink-1"
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          onClick={() => window.print()}
          className="rounded bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground hover:opacity-90"
        >
          Print
        </button>
      </div>

      {error && <p className="mb-4 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      <div className="chart-card overflow-x-auto rounded-xl bg-card shadow-sm">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-line text-left text-ink-3">
              <th className="p-3">Period</th>
              <th className="p-3 text-right">GST/HST</th>
              {qcRegistered && <th className="p-3 text-right">QST</th>}
              <th className="p-3 text-right">Total</th>
              <th className="p-3 text-right">Receipts</th>
            </tr>
          </thead>
          <tbody>
            {periods.map((p) => (
              <tr key={p.period} className="border-b border-line">
                <td className="p-3">{p.period}</td>
                <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {formatMoney(p.gstHst, "CAD")}
                </td>
                {qcRegistered && (
                  <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                    {formatMoney(p.qst, "CAD")}
                  </td>
                )}
                <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {formatMoney(p.total, "CAD")}
                </td>
                <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {p.receiptCount}
                </td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="font-medium">
              <td className="p-3">Year total</td>
              <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                {formatMoney(totalGstHst, "CAD")}
              </td>
              {qcRegistered && (
                <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {formatMoney(totalQst, "CAD")}
                </td>
              )}
              <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                {formatMoney(totalTotal, "CAD")}
              </td>
              <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                {totalReceipts}
              </td>
            </tr>
          </tfoot>
        </table>
      </div>
      {loading && <p className="mt-2 text-xs text-ink-3">Loading…</p>}
    </div>
  );
}
