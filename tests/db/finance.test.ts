import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, TaxType } from "@prisma/client";
import {
  spendByCategory,
  spendByMerchant,
  spendTrend,
  spendSummary,
  itcByPeriod,
  listReceiptsForFinance,
  periodKeyMonth,
  quarterKey,
} from "@/lib/finance";
import { defaultEntityId } from "@/lib/dimensions";
import { JURISDICTION_NONE } from "@/lib/finance-query";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, departmentId?: string | null) {
  return db.user.create({
    data: {
      entraOid: `fin-${tag}-${Date.now()}-${Math.random()}`,
      email: `fin-${tag}-${Date.now()}-${Math.random()}@fin.test`,
      displayName: tag,
      departmentId: departmentId ?? null,
    },
  });
}

function uniqueCode(prefix: string): string {
  return `${prefix}${Math.floor(Math.random() * 1_000_000)}`;
}

async function mkEntity(tag: string) {
  return db.entity.create({
    data: { name: `fin-entity-${tag}-${Date.now()}-${Math.random()}`, code: uniqueCode("FE") },
  });
}

async function mkDepartment(tag: string) {
  return db.department.create({
    data: { code: uniqueCode("FD"), name: `fin-dept-${tag}-${Date.now()}-${Math.random()}` },
  });
}

async function mkTrip(tag: string, ownerId: string) {
  return db.trip.create({ data: { name: `trip-${tag}-${Date.now()}-${Math.random()}`, ownerId } });
}

async function mkCategory(tag: string) {
  return db.category.create({ data: { name: `cat-${tag}-${Date.now()}-${Math.random()}`, description: tag } });
}

async function mkReport(ownerId: string, status: ReportStatus) {
  return db.expenseReport.create({
    data: { name: `report-${Date.now()}-${Math.random()}`, ownerId, status },
  });
}

type ReceiptOpts = {
  ownerId: string;
  reportId?: string | null;
  tripId?: string | null;
  categoryId?: string | null;
  merchant?: string | null;
  merchantNormalized?: string | null;
  jurisdiction?: string | null;
  currency?: string | null;
  total?: string | null;
  homeAmount?: string | null;
  purchaseDate?: Date | null;
  createdAt?: Date;
  entityId?: string;
  taxes?: Array<{ type: TaxType; amount: string; homeAmount?: string | null; reclaimable?: boolean }>;
};

async function mkReceipt(opts: ReceiptOpts) {
  const { taxes, ...rest } = opts;
  return db.receipt.create({
    data: {
      imagePath: "/nonexistent.jpg",
      source: ReceiptSource.WEB,
      entityId: await defaultEntityId(),
      ...rest,
      taxes: taxes
        ? { create: taxes.map((t) => ({ ...t, homeAmount: t.homeAmount ?? null, reclaimable: t.reclaimable ?? false })) }
        : undefined,
    },
  });
}

describe("period helpers", () => {
  it("periodKeyMonth formats calendar months using UTC, zero-padded", () => {
    expect(periodKeyMonth(new Date(Date.UTC(2031, 0, 15)))).toBe("2031-01");
    expect(periodKeyMonth(new Date(Date.UTC(2031, 11, 31)))).toBe("2031-12");
  });

  it("quarterKey buckets months into calendar quarters", () => {
    expect(quarterKey(new Date(Date.UTC(2031, 0, 1)))).toBe("2031-Q1");
    expect(quarterKey(new Date(Date.UTC(2031, 2, 31)))).toBe("2031-Q1");
    expect(quarterKey(new Date(Date.UTC(2031, 3, 1)))).toBe("2031-Q2");
    expect(quarterKey(new Date(Date.UTC(2031, 5, 30)))).toBe("2031-Q2");
    expect(quarterKey(new Date(Date.UTC(2031, 6, 1)))).toBe("2031-Q3");
    expect(quarterKey(new Date(Date.UTC(2031, 8, 30)))).toBe("2031-Q3");
    expect(quarterKey(new Date(Date.UTC(2031, 9, 1)))).toBe("2031-Q4");
    expect(quarterKey(new Date(Date.UTC(2031, 11, 31)))).toBe("2031-Q4");
  });
});

describe("spendByCategory", () => {
  it("sums CAD amounts per category, buckets nulls as Uncategorized, sorts desc, excludes DRAFT report receipts", async () => {
    const user = await mkUser("cat1");
    const trip = await mkTrip("cat1", user.id);
    const catTravel = await mkCategory("cat1-travel");
    const catMeals = await mkCategory("cat1-meals");
    const report = await mkReport(user.id, ReportStatus.SUBMITTED);
    const draft = await mkReport(user.id, ReportStatus.DRAFT);

    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, categoryId: catTravel.id, total: "120.00" });
    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, categoryId: catTravel.id, total: "30.00" });
    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, categoryId: catMeals.id, total: "45.50" });
    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, categoryId: null, total: "10.00" });
    await mkReceipt({ ownerId: user.id, reportId: draft.id, tripId: trip.id, categoryId: catTravel.id, total: "999.00" });

    const result = await spendByCategory({ tripId: trip.id });

    expect(result).toEqual([
      { categoryId: catTravel.id, name: catTravel.name, total: 150, count: 2 },
      { categoryId: catMeals.id, name: catMeals.name, total: 45.5, count: 1 },
      { categoryId: null, name: "Uncategorized", total: 10, count: 1 },
    ]);
  });
});

describe("spendByMerchant", () => {
  it("rolls up merchantNormalized ?? merchant ?? Unknown, sorts desc, excludes DRAFT report receipts", async () => {
    const user = await mkUser("merch1");
    const trip = await mkTrip("merch1", user.id);
    const report = await mkReport(user.id, ReportStatus.SUBMITTED);
    const draft = await mkReport(user.id, ReportStatus.DRAFT);

    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, merchant: "AIR CANADA YYZ", merchantNormalized: "Air Canada", total: "500.00" });
    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, merchant: null, merchantNormalized: "Air Canada", total: "250.00" });
    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, merchant: "Uber", merchantNormalized: null, total: "40.00" });
    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, merchant: null, merchantNormalized: null, total: "15.00" });
    await mkReceipt({ ownerId: user.id, reportId: draft.id, tripId: trip.id, merchant: null, merchantNormalized: "Air Canada", total: "9999.00" });

    const result = await spendByMerchant({ tripId: trip.id });

    expect(result).toEqual([
      { merchant: "Air Canada", total: 750, count: 2 },
      { merchant: "Uber", total: 40, count: 1 },
      { merchant: "Unknown", total: 15, count: 1 },
    ]);
  });
});

describe("spendTrend", () => {
  it("zero-fills months with no data across an explicit range, excluding DRAFT report receipts", async () => {
    const user = await mkUser("trend-range");
    const trip = await mkTrip("trend-range", user.id);
    const report = await mkReport(user.id, ReportStatus.SUBMITTED);
    const draft = await mkReport(user.id, ReportStatus.DRAFT);

    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, total: "100.00", purchaseDate: new Date("2031-01-15") });
    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, total: "50.00", purchaseDate: new Date("2031-03-20") });
    await mkReceipt({ ownerId: user.id, reportId: draft.id, tripId: trip.id, total: "999.00", purchaseDate: new Date("2031-02-01") });

    const trend = await spendTrend({ tripId: trip.id, from: "2031-01-01", to: "2031-03-31" }, 12);

    expect(trend).toEqual([
      { period: "2031-01", total: 100 },
      { period: "2031-02", total: 0 },
      { period: "2031-03", total: 50 },
    ]);
  });

  it("defaults to the trailing `months` months ending the current month when no range is given", async () => {
    const user = await mkUser("trend-default");
    const trip = await mkTrip("trend-default", user.id);
    const report = await mkReport(user.id, ReportStatus.SUBMITTED);
    const now = new Date();

    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, total: "42.00", purchaseDate: now });

    const trend = await spendTrend({ tripId: trip.id }, 3);

    expect(trend).toHaveLength(3);
    expect(trend[2].period).toBe(periodKeyMonth(now));
    expect(trend[2].total).toBe(42);
    expect(trend[0].total).toBe(0);
  });

  it("anchors on filters.from and extends `months` forward when only `from` is given", async () => {
    const user = await mkUser("trend-fromonly");
    const trip = await mkTrip("trend-fromonly", user.id);
    const report = await mkReport(user.id, ReportStatus.SUBMITTED);

    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, total: "5.00", purchaseDate: new Date("2031-05-10") });

    const trend = await spendTrend({ tripId: trip.id, from: "2031-05-01" }, 3);

    expect(trend.map((t) => t.period)).toEqual(["2031-05", "2031-06", "2031-07"]);
    expect(trend[0].total).toBe(5);
  });

  it("anchors on filters.to and extends `months` backward when only `to` is given", async () => {
    const user = await mkUser("trend-toonly");
    const trip = await mkTrip("trend-toonly", user.id);
    const report = await mkReport(user.id, ReportStatus.SUBMITTED);

    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, total: "9.00", purchaseDate: new Date("2031-08-10") });

    const trend = await spendTrend({ tripId: trip.id, to: "2031-08-31" }, 3);

    expect(trend.map((t) => t.period)).toEqual(["2031-06", "2031-07", "2031-08"]);
    expect(trend[2].total).toBe(9);
  });
});

describe("spendSummary", () => {
  it("sums total/count and tax totals (all vs reclaimable-only), excluding DRAFT report receipts", async () => {
    const user = await mkUser("summary1");
    const trip = await mkTrip("summary1", user.id);
    const report = await mkReport(user.id, ReportStatus.SUBMITTED);
    const draft = await mkReport(user.id, ReportStatus.DRAFT);

    await mkReceipt({
      ownerId: user.id, reportId: report.id, tripId: trip.id, total: "100.00", jurisdiction: "ON",
      taxes: [{ type: TaxType.HST, amount: "13.00", homeAmount: "13.00", reclaimable: true }],
    });
    await mkReceipt({
      ownerId: user.id, reportId: report.id, tripId: trip.id, currency: "USD", total: "50.00", homeAmount: "67.50", jurisdiction: "US",
      taxes: [{ type: TaxType.US_SALES_TAX, amount: "4.00", homeAmount: "5.40", reclaimable: false }],
    });
    await mkReceipt({
      ownerId: user.id, reportId: report.id, tripId: trip.id, total: "200.00", jurisdiction: "BC",
      taxes: [
        { type: TaxType.GST, amount: "10.00", homeAmount: "10.00", reclaimable: true },
        { type: TaxType.PST, amount: "14.00", homeAmount: "14.00", reclaimable: false },
      ],
    });
    await mkReceipt({
      ownerId: user.id, reportId: draft.id, tripId: trip.id, total: "1000.00", jurisdiction: "ON",
      taxes: [{ type: TaxType.HST, amount: "130.00", homeAmount: "130.00", reclaimable: true }],
    });

    const summary = await spendSummary({ tripId: trip.id });

    expect(summary).toEqual({ total: 367.5, count: 3, taxTotal: 42.4, reclaimableTotal: 23 });
  });
});

describe("itcByPeriod", () => {
  const YEAR = 2031;

  it("sums reclaimable GST+HST and QST per calendar quarter from SUBMITTED/APPROVED receipts only", async () => {
    const user = await mkUser("itc1");
    const submitted = await mkReport(user.id, ReportStatus.SUBMITTED);
    const approved = await mkReport(user.id, ReportStatus.APPROVED);
    const draft = await mkReport(user.id, ReportStatus.DRAFT);

    // Q1: ON receipt, reclaimable HST
    await mkReceipt({
      ownerId: user.id, reportId: submitted.id, total: "113.00", jurisdiction: "ON",
      purchaseDate: new Date(`${YEAR}-01-15`),
      taxes: [{ type: TaxType.HST, amount: "13.00", homeAmount: "13.00", reclaimable: true }],
    });
    // Q1: BC receipt, reclaimable GST + non-reclaimable PST
    await mkReceipt({
      ownerId: user.id, reportId: submitted.id, total: "107.00", jurisdiction: "BC",
      purchaseDate: new Date(`${YEAR}-02-10`),
      taxes: [
        { type: TaxType.GST, amount: "5.00", homeAmount: "5.00", reclaimable: true },
        { type: TaxType.PST, amount: "7.00", homeAmount: "7.00", reclaimable: false },
      ],
    });
    // Q2: QC receipt, reclaimable GST + reclaimable QST
    await mkReceipt({
      ownerId: user.id, reportId: approved.id, total: "114.98", jurisdiction: "QC",
      purchaseDate: new Date(`${YEAR}-04-05`),
      taxes: [
        { type: TaxType.GST, amount: "5.00", homeAmount: "5.00", reclaimable: true },
        { type: TaxType.QST, amount: "9.98", homeAmount: "9.98", reclaimable: true },
      ],
    });
    // Q2: US receipt, non-reclaimable sales tax only -> contributes nothing
    await mkReceipt({
      ownerId: user.id, reportId: approved.id, total: "108.00", jurisdiction: "US",
      purchaseDate: new Date(`${YEAR}-05-01`),
      taxes: [{ type: TaxType.US_SALES_TAX, amount: "8.00", homeAmount: "8.00", reclaimable: false }],
    });
    // DRAFT report -> excluded entirely
    await mkReceipt({
      ownerId: user.id, reportId: draft.id, total: "1000.00", jurisdiction: "ON",
      purchaseDate: new Date(`${YEAR}-01-20`),
      taxes: [{ type: TaxType.HST, amount: "130.00", homeAmount: "130.00", reclaimable: true }],
    });

    const periods = await itcByPeriod(YEAR);

    expect(periods).toEqual([
      { period: `${YEAR}-Q1`, gstHst: 18, qst: 0, total: 18, receiptCount: 2 },
      { period: `${YEAR}-Q2`, gstHst: 5, qst: 9.98, total: 14.98, receiptCount: 1 },
      { period: `${YEAR}-Q3`, gstHst: 0, qst: 0, total: 0, receiptCount: 0 },
      { period: `${YEAR}-Q4`, gstHst: 0, qst: 0, total: 0, receiptCount: 0 },
    ]);
  });
});

describe("listReceiptsForFinance", () => {
  it("returns filtered receipts ordered by purchase date desc, honoring limit, with drill-down relations included", async () => {
    const user = await mkUser("list1");
    const trip = await mkTrip("list1", user.id);
    const cat = await mkCategory("list1");
    const report = await mkReport(user.id, ReportStatus.SUBMITTED);
    const draft = await mkReport(user.id, ReportStatus.DRAFT);

    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, categoryId: cat.id, merchant: "A", total: "10.00", purchaseDate: new Date("2031-01-01") });
    const r2 = await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, categoryId: cat.id, merchant: "B", total: "20.00", purchaseDate: new Date("2031-01-03") });
    const r3 = await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, categoryId: cat.id, merchant: "C", total: "30.00", purchaseDate: new Date("2031-01-02") });
    await mkReceipt({ ownerId: user.id, reportId: draft.id, tripId: trip.id, total: "999.00", purchaseDate: new Date("2031-01-05") });

    const results = await listReceiptsForFinance({ tripId: trip.id }, 2);

    expect(results.map((r) => r.id)).toEqual([r2.id, r3.id]);
    expect(results[0].owner.id).toBe(user.id);
    expect(results[0].category?.id).toBe(cat.id);
    expect(results[0].trip?.id).toBe(trip.id);
    expect(results[0].report?.id).toBe(report.id);
  });

  it("returns every matching receipt, unbounded, when limit is omitted (CSV export path)", async () => {
    // Regression for finding 1 of the Plan 5 final review: the CSV export must not silently
    // truncate at the query screen's 500-row cap, so this seeds past 500 rows - the old code
    // hardcoded take: 500 and would fail the uncapped assertion below.
    const ROWS = 505;
    const user = await mkUser("list-unbounded");
    const trip = await mkTrip("list-unbounded", user.id);
    const report = await mkReport(user.id, ReportStatus.SUBMITTED);

    const entityId = await defaultEntityId();
    await db.receipt.createMany({
      data: Array.from({ length: ROWS }, (_, i) => ({
        imagePath: "/nonexistent.jpg",
        source: ReceiptSource.WEB,
        ownerId: user.id,
        entityId,
        reportId: report.id,
        tripId: trip.id,
        total: "1.00",
        purchaseDate: new Date(Date.UTC(2031, 1, 1, 0, 0, i)),
      })),
    });

    const capped = await listReceiptsForFinance({ tripId: trip.id }, 500);
    expect(capped).toHaveLength(500);

    const uncapped = await listReceiptsForFinance({ tripId: trip.id });
    expect(uncapped).toHaveLength(ROWS);
  });
});

describe("FinanceFilters scoping", () => {
  it("defaults to both SUBMITTED and APPROVED reports", async () => {
    const user = await mkUser("scope-default");
    const trip = await mkTrip("scope-default", user.id);
    const submitted = await mkReport(user.id, ReportStatus.SUBMITTED);
    const approved = await mkReport(user.id, ReportStatus.APPROVED);
    await mkReceipt({ ownerId: user.id, reportId: submitted.id, tripId: trip.id, total: "10.00" });
    await mkReceipt({ ownerId: user.id, reportId: approved.id, tripId: trip.id, total: "20.00" });

    const summary = await spendSummary({ tripId: trip.id });
    expect(summary.total).toBe(30);
    expect(summary.count).toBe(2);
  });

  it("narrows to a single status when filters.status is set", async () => {
    const user = await mkUser("scope-narrow");
    const trip = await mkTrip("scope-narrow", user.id);
    const submitted = await mkReport(user.id, ReportStatus.SUBMITTED);
    const approved = await mkReport(user.id, ReportStatus.APPROVED);
    await mkReceipt({ ownerId: user.id, reportId: submitted.id, tripId: trip.id, total: "10.00" });
    await mkReceipt({ ownerId: user.id, reportId: approved.id, tripId: trip.id, total: "20.00" });

    const summary = await spendSummary({ tripId: trip.id, status: "APPROVED" });
    expect(summary.total).toBe(20);
    expect(summary.count).toBe(1);
  });

  it("excludes receipts with no report and DRAFT/REJECTED reports", async () => {
    const user = await mkUser("scope-exclude");
    const trip = await mkTrip("scope-exclude", user.id);
    const draft = await mkReport(user.id, ReportStatus.DRAFT);
    const rejected = await mkReport(user.id, ReportStatus.REJECTED);
    await mkReceipt({ ownerId: user.id, tripId: trip.id, total: "10.00" }); // no report
    await mkReceipt({ ownerId: user.id, reportId: draft.id, tripId: trip.id, total: "20.00" });
    await mkReceipt({ ownerId: user.id, reportId: rejected.id, tripId: trip.id, total: "30.00" });

    const summary = await spendSummary({ tripId: trip.id });
    expect(summary.total).toBe(0);
    expect(summary.count).toBe(0);
  });

  it("filters by personId, categoryId, and jurisdiction", async () => {
    const userA = await mkUser("scope-fields-a");
    const userB = await mkUser("scope-fields-b");
    const trip = await mkTrip("scope-fields", userA.id);
    const cat = await mkCategory("scope-fields");
    const reportA = await mkReport(userA.id, ReportStatus.SUBMITTED);
    const reportB = await mkReport(userB.id, ReportStatus.SUBMITTED);
    await mkReceipt({ ownerId: userA.id, reportId: reportA.id, tripId: trip.id, categoryId: cat.id, jurisdiction: "ON", total: "10.00" });
    await mkReceipt({ ownerId: userB.id, reportId: reportB.id, tripId: trip.id, jurisdiction: "BC", total: "20.00" });

    expect((await spendSummary({ tripId: trip.id, personId: userA.id })).total).toBe(10);
    expect((await spendSummary({ tripId: trip.id, categoryId: cat.id })).total).toBe(10);
    expect((await spendSummary({ tripId: trip.id, jurisdiction: "BC" })).total).toBe(20);
  });

  it("JURISDICTION_NONE selects exactly the null-jurisdiction receipts (parts sum to All)", async () => {
    const user = await mkUser("scope-nojur");
    const trip = await mkTrip("scope-nojur", user.id);
    const report = await mkReport(user.id, ReportStatus.SUBMITTED);
    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, jurisdiction: "ON", total: "10.00" });
    await mkReceipt({ ownerId: user.id, reportId: report.id, tripId: trip.id, jurisdiction: null, total: "7.00" });

    expect((await spendSummary({ tripId: trip.id })).total).toBe(17);
    expect((await spendSummary({ tripId: trip.id, jurisdiction: "ON" })).total).toBe(10);
    expect((await spendSummary({ tripId: trip.id, jurisdiction: JURISDICTION_NONE })).total).toBe(7);

    const rows = await listReceiptsForFinance({ tripId: trip.id, jurisdiction: JURISDICTION_NONE });
    expect(rows).toHaveLength(1);
    expect(rows[0].jurisdiction).toBeNull();
  });

  it("filters by entityId (per-receipt) and departmentId (via the receipt's owner)", async () => {
    const deptA = await mkDepartment("scope-dims-a");
    const deptB = await mkDepartment("scope-dims-b");
    const userA = await mkUser("scope-dims-a", deptA.id);
    const userB = await mkUser("scope-dims-b", deptB.id);
    const trip = await mkTrip("scope-dims", userA.id);
    const entityA = await mkEntity("scope-dims-a");
    const entityB = await mkEntity("scope-dims-b");
    const reportA = await mkReport(userA.id, ReportStatus.SUBMITTED);
    const reportB = await mkReport(userB.id, ReportStatus.SUBMITTED);
    await mkReceipt({ ownerId: userA.id, reportId: reportA.id, tripId: trip.id, entityId: entityA.id, total: "10.00" });
    await mkReceipt({ ownerId: userB.id, reportId: reportB.id, tripId: trip.id, entityId: entityB.id, total: "20.00" });

    expect((await spendSummary({ tripId: trip.id, entityId: entityA.id })).total).toBe(10);
    expect((await spendSummary({ tripId: trip.id, entityId: entityB.id })).total).toBe(20);
    expect((await spendSummary({ tripId: trip.id, departmentId: deptA.id })).total).toBe(10);
    expect((await spendSummary({ tripId: trip.id, departmentId: deptB.id })).total).toBe(20);

    const rows = await listReceiptsForFinance({ tripId: trip.id, entityId: entityA.id });
    expect(rows).toHaveLength(1);
    expect(rows[0].entity.id).toBe(entityA.id);
    expect(rows[0].owner.department?.id).toBe(deptA.id);
  });

  it("falls back to createdAt for date-range filtering when purchaseDate is null", async () => {
    const user = await mkUser("scope-createdat");
    const trip = await mkTrip("scope-createdat", user.id);
    const report = await mkReport(user.id, ReportStatus.SUBMITTED);
    await mkReceipt({
      ownerId: user.id, reportId: report.id, tripId: trip.id, total: "77.00",
      purchaseDate: null, createdAt: new Date("2031-06-15T12:00:00Z"),
    });

    const inRange = await spendSummary({ tripId: trip.id, from: "2031-06-01", to: "2031-06-30" });
    expect(inRange.total).toBe(77);

    const outOfRange = await spendSummary({ tripId: trip.id, from: "2031-07-01", to: "2031-07-31" });
    expect(outOfRange.total).toBe(0);
  });

  it("filters by purchaseDate range when present, ignoring createdAt", async () => {
    const user = await mkUser("scope-purchasedate");
    const trip = await mkTrip("scope-purchasedate", user.id);
    const report = await mkReport(user.id, ReportStatus.SUBMITTED);
    await mkReceipt({
      ownerId: user.id, reportId: report.id, tripId: trip.id, total: "88.00",
      purchaseDate: new Date("2031-02-10"), createdAt: new Date("2031-09-01T00:00:00Z"),
    });

    const inRange = await spendSummary({ tripId: trip.id, from: "2031-02-01", to: "2031-02-28" });
    expect(inRange.total).toBe(88);
    const wrongWindow = await spendSummary({ tripId: trip.id, from: "2031-09-01", to: "2031-09-30" });
    expect(wrongWindow.total).toBe(0);
  });
});
