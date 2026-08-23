import { describe, it, expect } from "vitest";
import {
  collapseTopN,
  formatPeriodLabel,
  computePeriodRange,
  computeYtdRange,
  computeTrailingMonthsRange,
} from "@/lib/finance-chart";

describe("collapseTopN", () => {
  it("returns rows unchanged when at or under the limit", () => {
    const rows = [
      { label: "Travel", total: 100, count: 2 },
      { label: "Meals", total: 50, count: 1 },
    ];
    expect(collapseTopN(rows, 8)).toEqual(rows);
  });

  it("collapses everything past n into a single Other row", () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ label: `Cat${i}`, total: 10 - i, count: 1 }));
    const collapsed = collapseTopN(rows, 8);
    expect(collapsed).toHaveLength(9);
    expect(collapsed.slice(0, 8)).toEqual(rows.slice(0, 8));
    expect(collapsed[8]).toEqual({ label: "Other", total: 3, count: 2 }); // rows[8].total=2, rows[9].total=1
  });

  it("sums totals to 2dp without floating-point drift", () => {
    const rows = [
      { label: "A", total: 1, count: 1 },
      { label: "B", total: 0.1, count: 1 },
      { label: "C", total: 0.2, count: 1 },
    ];
    const collapsed = collapseTopN(rows, 1);
    expect(collapsed).toEqual([
      { label: "A", total: 1, count: 1 },
      { label: "Other", total: 0.3, count: 2 },
    ]);
  });

  it("returns an empty array unchanged", () => {
    expect(collapseTopN([], 8)).toEqual([]);
  });
});

describe("formatPeriodLabel", () => {
  it("formats the long style as 'Mon YYYY' by default", () => {
    expect(formatPeriodLabel("2026-07")).toBe("Jul 2026");
  });

  it("formats the short style as 'Mon'", () => {
    expect(formatPeriodLabel("2026-07", "short")).toBe("Jul");
  });

  it("handles every month index", () => {
    expect(formatPeriodLabel("2026-01", "short")).toBe("Jan");
    expect(formatPeriodLabel("2026-12", "short")).toBe("Dec");
  });

  it("returns malformed input unchanged", () => {
    expect(formatPeriodLabel("not-a-period")).toBe("not-a-period");
    expect(formatPeriodLabel("2026-13")).toBe("2026-13");
  });
});

describe("computePeriodRange", () => {
  const now = new Date("2026-07-30T12:00:00.000Z");

  it("this-month spans the full calendar month", () => {
    expect(computePeriodRange("this-month", now)).toEqual({ from: "2026-07-01", to: "2026-07-31" });
  });

  it("last-month spans the prior calendar month", () => {
    expect(computePeriodRange("last-month", now)).toEqual({ from: "2026-06-01", to: "2026-06-30" });
  });

  it("last-month wraps across a year boundary in January", () => {
    expect(computePeriodRange("last-month", new Date("2026-01-15T00:00:00.000Z"))).toEqual({
      from: "2025-12-01",
      to: "2025-12-31",
    });
  });

  it("this-quarter spans the current calendar quarter", () => {
    expect(computePeriodRange("this-quarter", now)).toEqual({ from: "2026-07-01", to: "2026-09-30" });
  });

  it("this-quarter resolves Q1 correctly", () => {
    expect(computePeriodRange("this-quarter", new Date("2026-02-10T00:00:00.000Z"))).toEqual({
      from: "2026-01-01",
      to: "2026-03-31",
    });
  });

  it("this-year spans the full calendar year", () => {
    expect(computePeriodRange("this-year", now)).toEqual({ from: "2026-01-01", to: "2026-12-31" });
  });
});

describe("computeYtdRange", () => {
  it("spans Jan 1 of the current UTC year through today, inclusive", () => {
    expect(computeYtdRange(new Date("2026-07-30T12:00:00.000Z"))).toEqual({ from: "2026-01-01", to: "2026-07-30" });
  });

  it("resolves to Jan 1 through Jan 1 on New Year's Day", () => {
    expect(computeYtdRange(new Date("2026-01-01T05:00:00.000Z"))).toEqual({ from: "2026-01-01", to: "2026-01-01" });
  });
});

describe("computeTrailingMonthsRange", () => {
  it("spans the same day-of-month N months back through today", () => {
    expect(computeTrailingMonthsRange(3, new Date("2026-07-30T12:00:00.000Z"))).toEqual({
      from: "2026-04-30",
      to: "2026-07-30",
    });
  });

  it("wraps across a year boundary", () => {
    expect(computeTrailingMonthsRange(3, new Date("2026-02-10T00:00:00.000Z"))).toEqual({
      from: "2025-11-10",
      to: "2026-02-10",
    });
  });

  it("clamps into a shorter target month instead of overflowing (May 31st, 3 months back -> Feb 28/29)", () => {
    expect(computeTrailingMonthsRange(3, new Date("2026-05-31T00:00:00.000Z"))).toEqual({
      from: "2026-02-28",
      to: "2026-05-31",
    });
    expect(computeTrailingMonthsRange(3, new Date("2028-05-31T00:00:00.000Z"))).toEqual({
      from: "2028-02-29", // 2028 is a leap year
      to: "2028-05-31",
    });
  });
});
