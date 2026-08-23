"use client";

import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { formatMoney } from "@/lib/format";
import { formatPeriodLabel } from "@/lib/finance-chart";

// 12-month spend trend — single series, single hue (Global Constraints "Chart rules"):
// 2px line, dot on hover only (no resting dots), month grain, faint horizontal-only grid,
// no legend (one series), tooltip on hover.

type TrendRow = { period: string; total: number };
type TooltipPayloadEntry = { payload: TrendRow };

function TrendTooltip({ active, payload }: { active?: boolean; payload?: TooltipPayloadEntry[] }) {
  if (!active || !payload || payload.length === 0) return null;
  const row = payload[0].payload;
  return (
    <div className="rounded-md border border-line bg-card px-3 py-2 text-sm shadow-md">
      <p className="font-medium text-ink-1">{formatPeriodLabel(row.period)}</p>
      <p className="text-ink-2" style={{ fontVariantNumeric: "tabular-nums" }}>{formatMoney(row.total, "CAD")}</p>
    </div>
  );
}

export function TrendChart({ data }: { data: TrendRow[] }) {
  const hasData = data.some((d) => d.total > 0);

  return (
    <div className="chart-card rounded-xl bg-card p-4 shadow-sm">
      <h2 className="text-sm font-medium text-ink-2">Monthly trend</h2>
      {!hasData ? (
        <p className="mt-4 text-sm text-ink-3">No submitted expenses in this period yet.</p>
      ) : (
        <div style={{ width: "100%", height: 220 }}>
          <ResponsiveContainer>
            <LineChart data={data} margin={{ top: 8, right: 16, left: 8, bottom: 4 }}>
              <CartesianGrid horizontal vertical={false} stroke="var(--chart-grid)" />
              <XAxis
                dataKey="period"
                tickFormatter={(p: string) => formatPeriodLabel(p, "short")}
                axisLine={false}
                tickLine={false}
                tick={{ fontSize: 12, fill: "var(--foreground)" }}
              />
              <YAxis hide domain={[0, (max: number) => max * 1.15]} />
              <Tooltip content={<TrendTooltip />} cursor={{ stroke: "var(--chart-grid)" }} />
              <Line
                type="monotone"
                dataKey="total"
                stroke="var(--chart-1)"
                strokeWidth={2}
                dot={false}
                activeDot={{ r: 4, fill: "var(--chart-1)", stroke: "var(--background)", strokeWidth: 2 }}
                isAnimationActive={false}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
