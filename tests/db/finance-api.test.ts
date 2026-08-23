import { describe, it, expect, afterAll, vi } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient, ReceiptSource, ReportStatus, TaxType, Role } from "@prisma/client";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

import { auth } from "@/auth";
import { GET as summaryGET } from "@/app/api/finance/summary/route";
import { GET as receiptsGET } from "@/app/api/finance/receipts/route";
import { GET as itcGET } from "@/app/api/finance/itc/route";
import { GET as exportGET } from "@/app/api/finance/export/route";
import { parseFinanceFilters, parseYear, trendWindow, parseIsoDate, MAX_RANGE_DAYS } from "@/lib/finance-query";
import { defaultEntityId } from "@/lib/dimensions";
import { tripLabel } from "@/lib/trip-label";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();
afterAll(() => db.$disconnect());

function session(role: Role) {
  return { user: { id: `actor-${role}-${Math.random()}`, role } };
}

function req(path: string) {
  return new NextRequest(`http://localhost:3000${path}`);
}

async function mkUser(tag: string) {
  return db.user.create({
    data: { entraOid: `finapi-${tag}-${Date.now()}-${Math.random()}`, email: `finapi-${tag}-${Date.now()}-${Math.random()}@fin.test`, displayName: tag },
  });
}

async function mkReportWithReceipt(tag: string) {
  const user = await mkUser(tag);
  const category = await db.category.create({ data: { name: `finapi-cat-${tag}-${Date.now()}-${Math.random()}`, description: tag } });
  const trip = await db.trip.create({ data: { name: `finapi-trip-${tag}-${Date.now()}-${Math.random()}`, ownerId: user.id } });
  const report = await db.expenseReport.create({ data: { name: `finapi-report-${tag}-${Date.now()}-${Math.random()}`, ownerId: user.id, status: ReportStatus.SUBMITTED } });
  const receipt = await db.receipt.create({
    data: {
      imagePath: "/nonexistent.jpg",
      source: ReceiptSource.WEB,
      ownerId: user.id,
      entityId: await defaultEntityId(),
      reportId: report.id,
      tripId: trip.id,
      categoryId: category.id,
      merchant: "Air Canada YYZ",
      merchantNormalized: "Air Canada",
      currency: "CAD",
      total: "113.00",
      jurisdiction: "ON",
      reason: "Client visit",
      purchaseDate: new Date("2031-03-10"),
      taxes: { create: [{ type: TaxType.HST, amount: "13.00", homeAmount: "13.00", reclaimable: true }] },
    },
  });
  return { user, category, trip, report, receipt };
}

describe("finance API role gating", () => {
  it("summary: 403s an EMPLOYEE", async () => {
    mockedAuth.mockResolvedValue(session(Role.EMPLOYEE) as never);
    const res = await summaryGET(req("/api/finance/summary"));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });

  it("receipts: 403s an EMPLOYEE", async () => {
    mockedAuth.mockResolvedValue(session(Role.EMPLOYEE) as never);
    const res = await receiptsGET(req("/api/finance/receipts"));
    expect(res.status).toBe(403);
  });

  it("itc: 403s an EMPLOYEE", async () => {
    mockedAuth.mockResolvedValue(session(Role.EMPLOYEE) as never);
    const res = await itcGET(req("/api/finance/itc"));
    expect(res.status).toBe(403);
  });

  it("export: 403s an EMPLOYEE", async () => {
    mockedAuth.mockResolvedValue(session(Role.EMPLOYEE) as never);
    const res = await exportGET(req("/api/finance/export"));
    expect(res.status).toBe(403);
  });

  it("allows FINANCE and ADMIN through", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    expect((await summaryGET(req("/api/finance/summary"))).status).toBe(200);
    mockedAuth.mockResolvedValue(session(Role.ADMIN) as never);
    expect((await summaryGET(req("/api/finance/summary"))).status).toBe(200);
  });
});

describe("finance API filter parsing (400s)", () => {
  it("summary rejects a malformed `from` date", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await summaryGET(req("/api/finance/summary?from=not-a-date"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/from must be YYYY-MM-DD/);
  });

  it("summary rejects a malformed `to` date", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await summaryGET(req("/api/finance/summary?to=2031-13-99x"));
    expect(res.status).toBe(400);
  });

  it("summary rejects an invalid status", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await summaryGET(req("/api/finance/summary?status=DRAFT"));
    expect(res.status).toBe(400);
  });

  it("receipts rejects a malformed date filter", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await receiptsGET(req("/api/finance/receipts?from=2031/01/01"));
    expect(res.status).toBe(400);
  });

  it("export rejects a malformed date filter", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await exportGET(req("/api/finance/export?to=nope"));
    expect(res.status).toBe(400);
  });

  it("itc rejects a non-4-digit year", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await itcGET(req("/api/finance/itc?year=31"));
    expect(res.status).toBe(400);
  });

  it("summary rejects a calendar-invalid month (2031-13-01) despite matching the shape regex", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await summaryGET(req("/api/finance/summary?from=2031-13-01"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/from must be YYYY-MM-DD/);
  });

  it("summary rejects a calendar-invalid day (2031-02-30, Feb has no 30th)", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await summaryGET(req("/api/finance/summary?to=2031-02-30"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/to must be YYYY-MM-DD/);
  });

  it("summary accepts a genuinely valid calendar date", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await summaryGET(req("/api/finance/summary?from=2031-02-28&to=2031-03-01"));
    expect(res.status).toBe(200);
  });

  it("summary 400s a range spanning more than 366 days with /range too large/", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await summaryGET(req("/api/finance/summary?from=2031-01-01&to=2032-01-02"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/range too large/);
  });

  it("receipts 400s a range spanning more than 366 days with /range too large/", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await receiptsGET(req("/api/finance/receipts?from=2031-01-01&to=2032-01-02"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/range too large/);
  });

  it("export 400s a range spanning more than 366 days with /range too large/", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await exportGET(req("/api/finance/export?from=2031-01-01&to=2032-01-02"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/range too large/);
  });

  it("receipts 400s a one-sided `from` far enough in the past that defaulting `to` to today would exceed 366 days", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await receiptsGET(req("/api/finance/receipts?from=2000-01-01"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/range too large/);
  });

  it("itc defaults to the current year when omitted", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await itcGET(req("/api/finance/itc"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.periods).toHaveLength(4);
    expect(body.periods[0].period).toBe(`${new Date().getUTCFullYear()}-Q1`);
  });
});

describe("finance API happy paths", () => {
  it("summary returns summary/byCategory/byMerchant/trend scoped by tripId, with a 12-month trend", async () => {
    const { trip } = await mkReportWithReceipt("summary-happy");
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);

    // Explicit range: the receipt's purchaseDate (2031-03-10) predates "now", so relying on
    // parseFinanceFilters' no-range-means-YTD default here would exclude it.
    const res = await summaryGET(req(`/api/finance/summary?tripId=${trip.id}&from=2031-01-01&to=2031-12-31`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.summary.total).toBe(113);
    expect(body.byCategory[0].total).toBe(113);
    expect(body.byMerchant[0].merchant).toBe("Air Canada");
    expect(body.trend).toHaveLength(12);
  });

  it("receipts returns the filtered drill-down list", async () => {
    const { trip, receipt, user } = await mkReportWithReceipt("receipts-happy");
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);

    // Explicit range: see the summary test above for why the default YTD window would miss it.
    const res = await receiptsGET(req(`/api/finance/receipts?tripId=${trip.id}&from=2031-01-01&to=2031-12-31`));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.receipts.map((r: { id: string }) => r.id)).toEqual([receipt.id]);
    // Plan 22 final review: the shaped trip must be exactly {id, label} — no bare `name` or
    // raw `owner` (which would leak the trip owner's email) riding along on the wire.
    const tripField = body.receipts[0].trip;
    expect(tripField).toEqual({ id: trip.id, label: tripLabel(trip, user) });
    expect(tripField).not.toHaveProperty("name");
    expect(tripField).not.toHaveProperty("owner");
  });

  it("itc returns quarterly periods for a given year", async () => {
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    const res = await itcGET(req("/api/finance/itc?year=2031"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.periods.map((p: { period: string }) => p.period)).toEqual(["2031-Q1", "2031-Q2", "2031-Q3", "2031-Q4"]);
  });

  it("export streams an RFC4180 CSV attachment with the documented columns", async () => {
    const { trip, user, category, trip: sameTrip, report } = await mkReportWithReceipt("export-happy");
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);

    // Explicit range: see the summary test above for why the default YTD window would miss it.
    const res = await exportGET(req(`/api/finance/export?tripId=${trip.id}&from=2031-01-01&to=2031-12-31`));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/csv");
    expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="finance-export-\d{4}-\d{2}-\d{2}\.csv"$/);

    // Response#text() decodes as UTF-8 and strips a leading BOM per the Encoding spec, so
    // check the raw bytes for the BOM and use text() (BOM already stripped) for content.
    const bytes = new Uint8Array(await res.clone().arrayBuffer());
    expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xef, 0xbb, 0xbf]);

    const defaultEntity = await db.entity.findUniqueOrThrow({ where: { id: await defaultEntityId() } });

    const text = await res.text();
    const lines = text.trim().split("\r\n");
    expect(lines[0]).toBe(
      "Date,Owner,Merchant,Category,Trip,Reason,Currency,Amount,CAD Amount,Tax CAD,Reclaimable CAD,Jurisdiction,Report,Status,Entity,Department"
    );
    expect(lines[1]).toBe(
      `2031-03-10,${user.displayName},Air Canada,${category.name},${tripLabel(sameTrip, user)},Client visit,CAD,113.00,113.00,13.00,13.00,ON,${report.name},SUBMITTED,${defaultEntity.name},`
    );
  });
});

describe("finance-query pure helpers", () => {
  it("parseFinanceFilters passes through valid params and rejects bad dates", () => {
    const ok = parseFinanceFilters(new URLSearchParams({ from: "2031-01-01", to: "2031-01-31", status: "APPROVED" }));
    expect(ok).toEqual({ ok: true, filters: { from: "2031-01-01", to: "2031-01-31", status: "APPROVED" } });

    const bad = parseFinanceFilters(new URLSearchParams({ from: "01-01-2031" }));
    expect(bad.ok).toBe(false);
  });

  it("parseFinanceFilters defaults to year-to-date (Jan 1 of the current UTC year through today) when from/to are both absent", () => {
    const result = parseFinanceFilters(new URLSearchParams());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const now = new Date();
    expect(result.filters.from).toBe(`${now.getUTCFullYear()}-01-01`);
    expect(result.filters.to).toBe(now.toISOString().slice(0, 10));
  });

  it("parseFinanceFilters accepts a range up to MAX_RANGE_DAYS", () => {
    // 2031-01-01..2032-01-01 is exactly 366 days inclusive (spans a leap day).
    const result = parseFinanceFilters(new URLSearchParams({ from: "2031-01-01", to: "2032-01-01" }));
    expect(result).toEqual({ ok: true, filters: { from: "2031-01-01", to: "2032-01-01" } });
  });

  it("parseFinanceFilters rejects a range spanning more than MAX_RANGE_DAYS with /range too large/", () => {
    // 2031-01-01..2032-01-02 is 367 days inclusive - one day over the limit.
    const result = parseFinanceFilters(new URLSearchParams({ from: "2031-01-01", to: "2032-01-02" }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toMatch(/range too large/);
    expect(MAX_RANGE_DAYS).toBe(366);
  });

  it("parseFinanceFilters defaults `to` to today when only `from` is given, and clamps against it", () => {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);

    const isoDaysAgo = (days: number) => {
      const d = new Date(now);
      d.setUTCDate(d.getUTCDate() - days);
      return d.toISOString().slice(0, 10);
    };

    // A `from` 30 days back is well within MAX_RANGE_DAYS of today.
    const ok = parseFinanceFilters(new URLSearchParams({ from: isoDaysAgo(30) }));
    expect(ok).toEqual({ ok: true, filters: { from: isoDaysAgo(30), to: today } });

    // A `from` 400 days back would - once `to` is defaulted to today - exceed
    // MAX_RANGE_DAYS. Before this fix, a one-sided `from` was never clamped at all, so
    // this used to run buildWhere with an effectively unbounded (open-ended) window.
    const tooFar = parseFinanceFilters(new URLSearchParams({ from: isoDaysAgo(400) }));
    expect(tooFar.ok).toBe(false);
    if (tooFar.ok) return;
    expect(tooFar.error).toMatch(/range too large/);
  });

  it("parseFinanceFilters defaults `from` to Jan 1 (UTC) of `to`'s year when only `to` is given", () => {
    const result = parseFinanceFilters(new URLSearchParams({ to: "2031-06-15" }));
    expect(result).toEqual({ ok: true, filters: { from: "2031-01-01", to: "2031-06-15" } });
  });

  it("parseYear defaults to the current year and rejects non-4-digit input", () => {
    expect(parseYear(new URLSearchParams())).toEqual({ ok: true, year: new Date().getUTCFullYear() });
    expect(parseYear(new URLSearchParams({ year: "2031" }))).toEqual({ ok: true, year: 2031 });
    expect(parseYear(new URLSearchParams({ year: "abcd" })).ok).toBe(false);
  });

  it("trendWindow spans a trailing 12-month window ending at `to`, ignoring `from`", () => {
    const window = trendWindow({ to: "2031-06-15" }, 12);
    expect(window).toEqual({ from: "2030-07-01", to: "2031-06-30" });
  });

  it("trendWindow defaults to now when `to` is absent", () => {
    const window = trendWindow({}, 3);
    const now = new Date();
    const expectedTo = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
    expect(window.to).toBe(expectedTo);
  });

  describe("parseIsoDate", () => {
    it("rejects a calendar-invalid month (13)", () => {
      expect(parseIsoDate("2031-13-01")).toBeNull();
    });

    it("rejects a calendar-invalid day (Feb 30th)", () => {
      expect(parseIsoDate("2031-02-30")).toBeNull();
    });

    it("rejects a calendar-invalid day (Apr 31st - 30-day month)", () => {
      expect(parseIsoDate("2031-04-31")).toBeNull();
    });

    it("accepts a valid, non-leap-year Feb 28th", () => {
      const d = parseIsoDate("2031-02-28");
      expect(d).not.toBeNull();
      expect(d!.toISOString().slice(0, 10)).toBe("2031-02-28");
    });

    it("accepts Feb 29th only in a leap year", () => {
      expect(parseIsoDate("2032-02-29")).not.toBeNull(); // 2032 is a leap year
      expect(parseIsoDate("2031-02-29")).toBeNull(); // 2031 is not
    });

    it("rejects a malformed shape", () => {
      expect(parseIsoDate("2031/02/28")).toBeNull();
      expect(parseIsoDate("not-a-date")).toBeNull();
    });
  });
});
