// Pure, framework-free helpers backing the finance dashboard charts (src/components/finance/*).
// Kept separate from the chart components so the top-8+Other collapse and period-label logic
// can be unit-tested without rendering React/recharts.

export type SpendRow = { label: string; total: number; count: number };

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// Collapses a desc-sorted spend breakdown (by category or by merchant) to its top `n` rows
// plus a single "Other" row summing whatever remains. A no-op when there's nothing to
// collapse. Assumes `rows` is already sorted desc by total, matching the finance API's
// contract for byCategory/byMerchant.
export function collapseTopN(rows: SpendRow[], n = 8): SpendRow[] {
  if (rows.length <= n) return rows;
  const top = rows.slice(0, n);
  const rest = rows.slice(n);
  const other = rest.reduce(
    (acc, r) => ({ label: "Other", total: round2(acc.total + r.total), count: acc.count + r.count }),
    { label: "Other", total: 0, count: 0 }
  );
  return [...top, other];
}

const MONTH_ABBR = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Formats a trend period key ("2026-07") for chart display. "short" is for axis ticks
// ("Jul"), "long" (default) is for tooltips/labels ("Jul 2026"). Unrecognized input is
// returned as-is rather than throwing — a chart tick renderer shouldn't crash on bad data.
export function formatPeriodLabel(period: string, style: "short" | "long" = "long"): string {
  const match = /^(\d{4})-(\d{2})$/.exec(period);
  if (!match) return period;
  const [, year, month] = match;
  const abbr = MONTH_ABBR[Number(month) - 1];
  if (!abbr) return period;
  return style === "short" ? abbr : `${abbr} ${year}`;
}

export type PeriodPreset = "this-month" | "last-month" | "this-quarter" | "this-year";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function toIso(y: number, m: number, d: number): string {
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

// m is 1-indexed (1 = January); returns the last calendar day of that month.
function lastDayOfMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// Resolves a PeriodPicker preset to an inclusive [from, to] ISO date range, anchored on
// `now` (UTC, so this is stable regardless of the caller's local timezone). Exported so
// PeriodPicker's preset->range mapping is unit-testable independent of React state.
export function computePeriodRange(preset: PeriodPreset, now: Date = new Date()): { from: string; to: string } {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;

  switch (preset) {
    case "this-month":
      return { from: toIso(y, m, 1), to: toIso(y, m, lastDayOfMonth(y, m)) };
    case "last-month": {
      const lm = m === 1 ? 12 : m - 1;
      const ly = m === 1 ? y - 1 : y;
      return { from: toIso(ly, lm, 1), to: toIso(ly, lm, lastDayOfMonth(ly, lm)) };
    }
    case "this-quarter": {
      const qStart = Math.floor((m - 1) / 3) * 3 + 1;
      const qEnd = qStart + 2;
      return { from: toIso(y, qStart, 1), to: toIso(y, qEnd, lastDayOfMonth(y, qEnd)) };
    }
    case "this-year":
      return { from: toIso(y, 1, 1), to: toIso(y, 12, 31) };
  }
}

// QueryScreen's preset chips - a distinct set from PeriodPicker's (dashboard) presets, so
// kept as separate functions rather than folded into PeriodPreset/computePeriodRange.

// Year-to-date: Jan 1 of the current UTC year through today, inclusive - the exact same
// window parseFinanceFilters defaults to when a request omits from/to, so a person/query
// screen that explicitly selects "YTD" produces the identical range the server would have
// applied anyway.
export function computeYtdRange(now: Date = new Date()): { from: string; to: string } {
  const y = now.getUTCFullYear();
  return { from: toIso(y, 1, 1), to: toIso(y, now.getUTCMonth() + 1, now.getUTCDate()) };
}

// Trailing N months: same day-of-month N months back through today, inclusive. When the
// anchor day doesn't exist in the target month (e.g. May 31st, 3 months back -> February),
// it clamps to that month's last day rather than overflowing into the next month.
export function computeTrailingMonthsRange(months: number, now: Date = new Date()): { from: string; to: string } {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth() + 1;
  const d = now.getUTCDate();

  let targetMonthIndex0 = m - 1 - months; // 0-indexed, may go negative
  let targetYear = y;
  while (targetMonthIndex0 < 0) {
    targetMonthIndex0 += 12;
    targetYear -= 1;
  }
  const targetMonth = targetMonthIndex0 + 1;
  const targetDay = Math.min(d, lastDayOfMonth(targetYear, targetMonth));

  return { from: toIso(targetYear, targetMonth, targetDay), to: toIso(y, m, d) };
}
