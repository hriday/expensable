import { describe, it, expect } from "vitest";
import { isValidCustomRange, isWithinMaxRange } from "@/components/finance/PeriodPicker";

describe("isValidCustomRange", () => {
  it("accepts a range where from is before to", () => {
    expect(isValidCustomRange("2026-01-01", "2026-01-31")).toBe(true);
  });

  it("accepts a single-day range where from equals to", () => {
    expect(isValidCustomRange("2026-01-15", "2026-01-15")).toBe(true);
  });

  it("rejects a range where from is after to", () => {
    expect(isValidCustomRange("2026-02-01", "2026-01-01")).toBe(false);
  });

  it("compares across a year boundary correctly", () => {
    expect(isValidCustomRange("2025-12-31", "2026-01-01")).toBe(true);
    expect(isValidCustomRange("2026-01-01", "2025-12-31")).toBe(false);
  });
});

describe("isWithinMaxRange", () => {
  it("accepts a range of exactly 366 days (matching the server's MAX_RANGE_DAYS)", () => {
    expect(isWithinMaxRange("2031-01-01", "2032-01-01")).toBe(true);
  });

  it("rejects a range of 367 days", () => {
    expect(isWithinMaxRange("2031-01-01", "2032-01-02")).toBe(false);
  });

  it("accepts a single-day range", () => {
    expect(isWithinMaxRange("2026-01-01", "2026-01-01")).toBe(true);
  });
});
