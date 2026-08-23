// Query-string parsing for the finance API routes. Kept separate from src/lib/finance.ts
// (Task 2's aggregation module) so the pure parsing logic is importable/testable without
// pulling in anything that depends on the request/response layer.
import { z } from "zod";
import type { FinanceFilters } from "@/lib/finance";

// Filter sentinel for "receipts with NO jurisdiction" (scan failed or manual entry left it
// null). Lives here (not finance.ts) so the client-side QueryScreen can import it without
// dragging the Prisma client into the browser bundle. "__none__" can't collide with a real
// value: jurisdictions come from the scanner as region codes (ON/AB/US/...).
export const JURISDICTION_NONE = "__none__";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Validates both the YYYY-MM-DD shape and calendar validity: `new Date(...)` silently
// rolls invalid dates forward (e.g. 2031-02-30 -> 2031-03-02, 2031-13-01 -> 2032-01-01)
// instead of rejecting them, so round-trip the parsed date back to a string and compare -
// a real calendar date round-trips exactly, a rolled-over one doesn't. Shared by every
// from/to filter so a bogus calendar date 400s instead of silently shifting the query
// window (or reaching the DB layer and behaving unpredictably).
export function parseIsoDate(value: string): Date | null {
  if (!DATE_RE.test(value)) return null;
  const d = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10) === value ? d : null;
}

function isoDateField(label: string) {
  return z.string().refine((v) => parseIsoDate(v) !== null, { message: `${label} must be YYYY-MM-DD` });
}

const filtersSchema = z.object({
  from: isoDateField("from").optional(),
  to: isoDateField("to").optional(),
  personId: z.string().min(1).optional(),
  tripId: z.string().min(1).optional(),
  categoryId: z.string().min(1).optional(),
  jurisdiction: z.string().min(1).optional(),
  status: z.enum(["SUBMITTED", "APPROVED"]).optional(),
  entityId: z.string().min(1).optional(),
  departmentId: z.string().min(1).optional(),
});

const FILTER_KEYS = [
  "from",
  "to",
  "personId",
  "tripId",
  "categoryId",
  "jurisdiction",
  "status",
  "entityId",
  "departmentId",
] as const;

export type FilterParseResult = { ok: true; filters: FinanceFilters } | { ok: false; error: string };

// Every finance reporting window is bounded to this many days (inclusive), whether the
// range was typed in explicitly or defaulted to YTD. Exported so client-side range pickers
// (PeriodPicker) can clamp to the exact same limit the server enforces, and so the person
// drill-down / export routes never need to duplicate the constant.
export const MAX_RANGE_DAYS = 366;

// Inclusive day count between two YYYY-MM-DD strings, e.g. 2031-01-01..2031-01-31 -> 31.
export function rangeSpanDays(fromIso: string, toIso: string): number {
  const from = new Date(`${fromIso}T00:00:00.000Z`).getTime();
  const to = new Date(`${toIso}T00:00:00.000Z`).getTime();
  return Math.round((to - from) / 86_400_000) + 1;
}

export function rangeTooLargeMessage(spanDays: number): string {
  return `range too large: spans ${spanDays} days, max is ${MAX_RANGE_DAYS}`;
}

// Reads the finance filter fields off a URLSearchParams, validating date shape and status
// enum. Absent params are simply omitted (all filters are optional); present-but-invalid
// values fail with a message suitable for a 400 response body.
//
// Bounded reporting window - every path through this function leaves both from/to set and
// within MAX_RANGE_DAYS of each other, so buildWhere never runs an unbounded (or one-sided,
// effectively unbounded) date query:
//  - both absent: defaults to year-to-date (Jan 1 of the current UTC year through today) -
//    computed per request from `new Date()`, never hardcoded, so it rolls forward correctly
//    across a deploy that outlives a year boundary.
//  - only `to` given: `from` defaults to Jan 1 (UTC) of `to`'s year.
//  - only `from` given: `to` defaults to today (UTC).
//  - both given: used as-is.
// In every case, the (now fully resolved) span is then checked against MAX_RANGE_DAYS and
// 400s with a message matching /range too large/ if it's exceeded - e.g. an old `from` with
// no `to` can't sneak in an effectively-unbounded query by defaulting `to` to today.
export function parseFinanceFilters(searchParams: URLSearchParams): FilterParseResult {
  const raw: Record<string, string> = {};
  for (const key of FILTER_KEYS) {
    const value = searchParams.get(key);
    if (value !== null) raw[key] = value;
  }
  const parsed = filtersSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues.map((i) => i.message).join("; ") };

  const filters: FinanceFilters = { ...parsed.data };
  if (filters.from === undefined && filters.to === undefined) {
    const now = new Date();
    filters.from = `${now.getUTCFullYear()}-01-01`;
    filters.to = now.toISOString().slice(0, 10);
  } else if (filters.to === undefined) {
    filters.to = new Date().toISOString().slice(0, 10);
  } else if (filters.from === undefined) {
    filters.from = `${filters.to.slice(0, 4)}-01-01`;
  }

  // Every branch above leaves both set - TS can't see that across the separate optional
  // properties, so assert what's now a runtime invariant.
  const span = rangeSpanDays(filters.from!, filters.to!);
  if (span > MAX_RANGE_DAYS) return { ok: false, error: rangeTooLargeMessage(span) };
  return { ok: true, filters };
}

const yearSchema = z.string().regex(/^\d{4}$/, "year must be a 4-digit number");

export type YearParseResult = { ok: true; year: number } | { ok: false; error: string };

// ?year defaults to the current calendar year when absent.
export function parseYear(searchParams: URLSearchParams): YearParseResult {
  const raw = searchParams.get("year");
  if (raw === null) return { ok: true, year: new Date().getUTCFullYear() };
  const parsed = yearSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: parsed.error.issues.map((i) => i.message).join("; ") };
  return { ok: true, year: Number(raw) };
}

function monthStartUTC(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function addMonthsUTC(date: Date, n: number): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + n, 1));
}

// The trend chart always covers a trailing `months`-month window, regardless of how the
// other filters narrow the underlying data: anchored on filters.to (or "now" when absent),
// ignoring filters.from entirely (a narrow custom range shouldn't collapse the trend line).
export function trendWindow(filters: Pick<FinanceFilters, "to">, months = 12): { from: string; to: string } {
  const endMonth = filters.to ? monthStartUTC(new Date(`${filters.to}T00:00:00.000Z`)) : monthStartUTC(new Date());
  const startMonth = addMonthsUTC(endMonth, -(months - 1));
  const lastDayOfEndMonth = addMonthsUTC(endMonth, 1);
  lastDayOfEndMonth.setUTCDate(lastDayOfEndMonth.getUTCDate() - 1);
  return {
    from: startMonth.toISOString().slice(0, 10),
    to: lastDayOfEndMonth.toISOString().slice(0, 10),
  };
}
