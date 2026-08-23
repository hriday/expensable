import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";
import { getPersonOverview } from "@/lib/person";
import { defaultEntityId } from "@/lib/dimensions";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, opts: { managerId?: string | null; role?: Role } = {}) {
  return db.user.create({
    data: {
      entraOid: `person-${tag}-${Date.now()}-${Math.random()}`,
      email: `person-${tag}-${Date.now()}-${Math.random()}@person.test`,
      displayName: tag,
      managerId: opts.managerId ?? null,
      role: opts.role ?? Role.EMPLOYEE,
    },
  });
}

async function mkCategory(tag: string) {
  return db.category.create({ data: { name: `person-cat-${tag}-${Date.now()}-${Math.random()}`, description: tag } });
}

async function mkReport(opts: {
  ownerId: string;
  status?: ReportStatus;
  decidedAt?: Date | null;
  sageExportedAt?: Date | null;
  paidAt?: Date | null;
  paidById?: string | null;
}) {
  return db.expenseReport.create({
    data: {
      name: `person-report-${Date.now()}-${Math.random()}`,
      ownerId: opts.ownerId,
      status: opts.status ?? ReportStatus.APPROVED,
      decidedAt: opts.decidedAt ?? null,
      sageExportedAt: opts.sageExportedAt ?? null,
      paidAt: opts.paidAt ?? null,
      paidById: opts.paidById ?? null,
    },
  });
}

async function mkReceipt(opts: {
  ownerId: string;
  reportId: string;
  categoryId: string;
  total: string;
  purchaseDate: Date;
}) {
  return db.receipt.create({
    data: {
      imagePath: "/nonexistent.jpg",
      source: ReceiptSource.WEB,
      ownerId: opts.ownerId,
      entityId: await defaultEntityId(),
      reportId: opts.reportId,
      categoryId: opts.categoryId,
      total: opts.total,
      purchaseDate: opts.purchaseDate,
      merchant: "Test Merchant",
    },
  });
}

describe("getPersonOverview", () => {
  it("returns null for an unknown user id (existence-hiding 404)", async () => {
    const result = await getPersonOverview("does-not-exist", { from: "2031-01-01", to: "2031-12-31" });
    expect(result).toBeNull();
  });

  it("resolves managerName when the person has a manager, and null when they don't", async () => {
    const manager = await mkUser("mgr-a");
    const withManager = await mkUser("owner-with-mgr", { managerId: manager.id });
    const withoutManager = await mkUser("owner-without-mgr");

    const a = await getPersonOverview(withManager.id, { from: "2031-01-01", to: "2031-12-31" });
    const b = await getPersonOverview(withoutManager.id, { from: "2031-01-01", to: "2031-12-31" });

    expect(a?.user).toEqual({
      id: withManager.id,
      displayName: withManager.displayName,
      email: withManager.email,
      managerName: manager.displayName,
    });
    expect(b?.user.managerName).toBeNull();
  });

  it("partitions unpaid (APPROVED + paidAt null, ignoring range) from paid (respects range), sums owedTotal, and aggregates spendByCategory over the range", async () => {
    const owner = await mkUser("owner-partition");
    const finance = await mkUser("finance-partition", { role: Role.FINANCE });
    const otherOwner = await mkUser("owner-other-partition");
    const travel = await mkCategory("travel-partition");

    // Unpaid: APPROVED, no paidAt. decidedAt is inside the query range here, but a later
    // test proves this bucket doesn't actually care about the range at all.
    const unpaidReport = await mkReport({ ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2031-02-01") });
    await mkReceipt({ ownerId: owner.id, reportId: unpaidReport.id, categoryId: travel.id, total: "100.00", purchaseDate: new Date("2031-02-01") });

    // Paid, decidedAt inside the range -> included in `paid`.
    const paidInRange = await mkReport({
      ownerId: owner.id,
      status: ReportStatus.APPROVED,
      decidedAt: new Date("2031-06-01"),
      sageExportedAt: new Date("2031-06-02"),
      paidAt: new Date("2031-06-05"),
      paidById: finance.id,
    });
    await mkReceipt({ ownerId: owner.id, reportId: paidInRange.id, categoryId: travel.id, total: "50.00", purchaseDate: new Date("2031-06-01") });

    // Paid, decidedAt outside the range -> excluded from `paid`, and its receipt (dated
    // outside the range too) excluded from spendByCategory.
    const paidOutOfRange = await mkReport({
      ownerId: owner.id,
      status: ReportStatus.APPROVED,
      decidedAt: new Date("2029-01-01"),
      sageExportedAt: new Date("2029-01-02"),
      paidAt: new Date("2029-01-05"),
      paidById: finance.id,
    });
    await mkReceipt({ ownerId: owner.id, reportId: paidOutOfRange.id, categoryId: travel.id, total: "999.00", purchaseDate: new Date("2029-01-01") });

    // DRAFT report - never eligible for either bucket, never counted in spend.
    const draft = await mkReport({ ownerId: owner.id, status: ReportStatus.DRAFT });
    await mkReceipt({ ownerId: owner.id, reportId: draft.id, categoryId: travel.id, total: "777.00", purchaseDate: new Date("2031-03-01") });

    // A different person's report - must never leak into this person's view.
    const otherReport = await mkReport({ ownerId: otherOwner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2031-02-01") });
    await mkReceipt({ ownerId: otherOwner.id, reportId: otherReport.id, categoryId: travel.id, total: "555.00", purchaseDate: new Date("2031-02-01") });

    const result = await getPersonOverview(owner.id, { from: "2031-01-01", to: "2031-12-31" });
    expect(result).not.toBeNull();

    expect(result!.unpaid.map((r) => r.id)).toEqual([unpaidReport.id]);
    expect(result!.unpaid[0]).toMatchObject({
      id: unpaidReport.id,
      status: "APPROVED",
      totalCad: "100.00",
      receiptCount: 1,
      paidAt: null,
      paidByName: null,
    });

    expect(result!.paid.map((r) => r.id)).toEqual([paidInRange.id]);
    expect(result!.paid[0]).toMatchObject({
      id: paidInRange.id,
      status: "APPROVED",
      totalCad: "50.00",
      receiptCount: 1,
      paidByName: finance.displayName,
    });
    expect(result!.paid[0].paidAt).not.toBeNull();
    expect(result!.paid[0].sageExportedAt).not.toBeNull();

    expect(result!.owedTotal).toBe("100.00");

    expect(result!.spendByCategory).toEqual([{ categoryName: travel.name, totalCad: "150.00", receiptCount: 2 }]);
  });

  it("unpaid ignores the range entirely - still returned when the range excludes the report's decidedAt", async () => {
    const owner = await mkUser("owner-unpaid-ignores-range");
    const travel = await mkCategory("travel-ignore-range");

    const unpaidReport = await mkReport({ ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2031-02-01") });
    await mkReceipt({ ownerId: owner.id, reportId: unpaidReport.id, categoryId: travel.id, total: "42.00", purchaseDate: new Date("2031-02-01") });

    // A range that excludes both the report's decidedAt and the receipt's purchaseDate.
    const result = await getPersonOverview(owner.id, { from: "2025-01-01", to: "2025-12-31" });
    expect(result).not.toBeNull();

    expect(result!.unpaid.map((r) => r.id)).toEqual([unpaidReport.id]);
    expect(result!.owedTotal).toBe("42.00");
    expect(result!.paid).toEqual([]);
    expect(result!.spendByCategory).toEqual([]);
  });

  it("the paid bucket defensively requires status APPROVED, not just paidAt not-null", async () => {
    const owner = await mkUser("owner-defensive-status");
    const finance = await mkUser("finance-defensive-status", { role: Role.FINANCE });

    // setReportPaid only ever stamps paidAt on an APPROVED report, so this REJECTED-but-
    // paidAt-set row can only arise from a direct write (e.g. a bug elsewhere, or a future
    // code path that doesn't go through payments.ts) - it must not surface as "paid".
    const rejectedButStamped = await mkReport({
      ownerId: owner.id,
      status: ReportStatus.REJECTED,
      decidedAt: new Date("2031-06-01"),
      paidAt: new Date("2031-06-05"),
      paidById: finance.id,
    });
    await mkReceipt({
      ownerId: owner.id,
      reportId: rejectedButStamped.id,
      categoryId: await mkCategory("travel-defensive-status").then((c) => c.id),
      total: "10.00",
      purchaseDate: new Date("2031-06-01"),
    });

    const result = await getPersonOverview(owner.id, { from: "2031-01-01", to: "2031-12-31" });
    expect(result).not.toBeNull();
    expect(result!.paid).toEqual([]);
  });
});
