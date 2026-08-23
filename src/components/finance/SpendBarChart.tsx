"use client";

import { Bar, BarChart, CartesianGrid, LabelList, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { formatMoney } from "@/lib/format";
import { collapseTopN, type SpendRow } from "@/lib/finance-chart";

// Horizontal ranking bar chart, reused for both "spend by category" and "top merchants" —
// single measure, single hue (Global Constraints "Chart rules"): identity lives on the
// category axis labels, not color; no legend (one series); thin bars with a 4px rounded
// end at the value tip only; direct value labels in text ink, tabular-nums; faint
// horizontal-only grid; tooltip on hover/focus.

type TooltipPayloadEntry = { payload: SpendRow };

function ChartTooltip({ active, payload }: { active?: boolean; payload?: TooltipPayloadEntry[] }) {
  if (!active || !payload || payload.length === 0) return null;
  const row = payload[0].payload;
  return (
    <div className="rounded-md border border-line bg-card px-3 py-2 text-sm shadow-md">
      <p className="font-medium text-ink-1">{row.label}</p>
      <p className="text-ink-2" style={{ fontVariantNumeric: "tabular-nums" }}>
        {formatMoney(row.total, "CAD")} · {row.count} receipt{row.count === 1 ? "" : "s"}
      </p>
    </div>
  );
}

export function SpendBarChart({ title, rows }: { title: string; rows: SpendRow[] }) {
  const data = collapseTopN(rows, 8);
  const rowHeight = 34;
  const height = Math.max(120, data.length * rowHeight + 32);

  return (
    <div className="chart-card rounded-xl bg-card p-4 shadow-sm">
      <h2 className="text-sm font-medium text-ink-2">{title}</h2>
      {data.length === 0 ? (
        <p className="mt-4 text-sm text-ink-3">No submitted expenses in this period yet.</p>
      ) : (
        <div style={{ width: "100%", height }}>
          <ResponsiveContainer>
            <BarChart data={data} layout="vertical" margin={{ top: 4, right: 96, left: 8, bottom: 4 }} barCategoryGap="28%">
              <CartesianGrid horizontal vertical={false} stroke="var(--chart-grid)" />
              <XAxis type="number" hide domain={[0, (max: number) => max * 1.15]} />
              <YAxis
                type="category"
                dataKey="label"
                width="auto"
                axisLine={false}
                tickLine={false}
                tick={{ fontSize: 12, fill: "var(--foreground)" }}
              />
              <Tooltip content={<ChartTooltip />} cursor={{ fill: "var(--chart-grid)" }} />
              <Bar dataKey="total" fill="var(--chart-1)" barSize={18} radius={[0, 4, 4, 0]} isAnimationActive={false}>
                <LabelList
                  dataKey="total"
                  position="right"
                  formatter={(value: string | number | boolean | null | undefined) =>
                    typeof value === "number" ? formatMoney(value, "CAD") : ""
                  }
                  style={{ fill: "var(--foreground)", fontSize: 12, fontVariantNumeric: "tabular-nums" }}
                />
              </Bar>
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}
    </div>
  );
}
