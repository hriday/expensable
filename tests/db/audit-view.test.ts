import { describe, it, expect, afterAll, vi } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";
import { getAuditYear, getAuditReportDetail, getAuditYearOptions } from "@/lib/audit-view";
import { canAccessBanking } from "@/lib/banking";
import { recategorizeReceipt } from "@/lib/recategorize";
import { defaultEntityId } from "@/lib/dimensions";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

import { auth } from "@/auth";
import { GET as auditYearGET } from "@/app/api/audit/year/route";
import { GET as itcGET } from "@/app/api/finance/itc/route";
import { GET as adminUsersGET } from "@/app/api/admin/users/route";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();
afterAll(() => db.$disconnect());

function session(role: Role) {
  return { user: { id: `actor-${role}-${Date.now()}-${Math.random()}`, role } };
}

function req(path: string) {
  return new NextRequest(`http://localhost:3000${path}`);
}

async function mkUser(tag: string, opts: { role?: Role } = {}) {
  return db.user.create({
    data: {
      entraOid: `audit-${tag}-${Date.now()}-${Math.random()}`,
      email: `audit-${tag}-${Date.now()}-${Math.random()}@audit.test`,
      displayName: tag,
      role: opts.role ?? Role.EMPLOYEE,
    },
  });
}

async function mkCategory(tag: string) {
  return db.category.create({ data: { name: `audit-cat-${tag}-${Date.now()}-${Math.random()}`, description: tag } });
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
      name: `audit-report-${Date.now()}-${Math.random()}`,
      ownerId: opts.ownerId,
      status: opts.status ?? ReportStatus.APPROVED,
      decidedAt: opts.decidedAt ?? null,
      sageExportedAt: opts.sageExportedAt ?? null,
      paidAt: opts.paidAt ?? null,
      paidById: opts.paidById ?? null,
    },
  });
}

async function mkReceipt(opts: { ownerId: string; reportId: string; categoryId?: string; total?: string; purchaseDate?: Date }) {
  return db.receipt.create({
    data: {
      imagePath: "/nonexistent.jpg",
      source: ReceiptSource.WEB,
      ownerId: opts.ownerId,
      entityId: await defaultEntityId(),
      reportId: opts.reportId,
      categoryId: opts.categoryId,
      total: opts.total ?? "10.00",
      purchaseDate: opts.purchaseDate ?? new Date(),
      merchant: "Audit Test Merchant",
      currency: "CAD",
    },
  });
}

describe("getAuditYear", () => {
  it("partitions by decidedAt calendar year and excludes DRAFT/SUBMITTED", async () => {
    const owner = await mkUser("owner-partition");
    const category = await mkCategory("partition");

    const inYear = await mkReport({ ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2031-06-15T12:00:00Z") });
    await mkReceipt({ ownerId: owner.id, reportId: inYear.id, categoryId: category.id, total: "100.00" });

    const outOfYear = await mkReport({ ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2030-06-15T12:00:00Z") });
    await mkReceipt({ ownerId: owner.id, reportId: outOfYear.id, categoryId: category.id, total: "999.00" });

    const rejectedInYear = await mkReport({ ownerId: owner.id, status: ReportStatus.REJECTED, decidedAt: new Date("2031-01-01T00:00:00Z") });
    await mkReceipt({ ownerId: owner.id, reportId: rejectedInYear.id, categoryId: category.id, total: "50.00" });

    const draft = await mkReport({ ownerId: owner.id, status: ReportStatus.DRAFT, decidedAt: null });
    await mkReceipt({ ownerId: owner.id, reportId: draft.id, categoryId: category.id, total: "777.00" });

    const submitted = await mkReport({ ownerId: owner.id, status: ReportStatus.SUBMITTED, decidedAt: null });
    await mkReceipt({ ownerId: owner.id, reportId: submitted.id, categoryId: category.id, total: "888.00" });

    const boundaryStart = await mkReport({ ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2031-01-01T00:00:00.000Z") });
    const boundaryEnd = await mkReport({ ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2031-12-31T23:59:59.999Z") });

    const result = await getAuditYear(2031);
    const ids = result.reports.map((r) => r.id);
    expect(ids).toContain(inYear.id);
    expect(ids).toContain(rejectedInYear.id);
    expect(ids).toContain(boundaryStart.id);
    expect(ids).toContain(boundaryEnd.id);
    expect(ids).not.toContain(outOfYear.id);
    expect(ids).not.toContain(draft.id);
    expect(ids).not.toContain(submitted.id);

    const row = result.reports.find((r) => r.id === inYear.id)!;
    expect(row).toMatchObject({
      id: inYear.id,
      status: "APPROVED",
      totalCad: "100.00",
      receiptCount: 1,
      owner: { displayName: owner.displayName, email: owner.email },
    });
    expect(row.decidedAt).toBe(new Date("2031-06-15T12:00:00Z").toISOString());
  });

  it("summary aggregates reportCount, byStatus, totalCad and includes an itc shape", async () => {
    const owner = await mkUser("owner-summary");
    const category = await mkCategory("summary");
    const approved = await mkReport({ ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2032-03-01T00:00:00Z") });
    await mkReceipt({ ownerId: owner.id, reportId: approved.id, categoryId: category.id, total: "40.00" });
    const rejected = await mkReport({ ownerId: owner.id, status: ReportStatus.REJECTED, decidedAt: new Date("2032-04-01T00:00:00Z") });
    await mkReceipt({ ownerId: owner.id, reportId: rejected.id, categoryId: category.id, total: "60.00" });

    const result = await getAuditYear(2032);
    expect(result.summary.reportCount).toBe(2);
    expect(result.summary.byStatus).toMatchObject({ APPROVED: 1, REJECTED: 1 });
    expect(result.summary.totalCad).toBe("100.00");
    expect(result.summary.itc).toEqual(
      expect.objectContaining({ gstHst: expect.any(String), qst: expect.any(String), total: expect.any(String) })
    );
  });

  it("derives approverName from the most recent report.approve/report.reject AuditLog entry", async () => {
    const owner = await mkUser("owner-approver");
    const approver = await mkUser("approver-a");
    const report = await mkReport({ ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2033-05-01T00:00:00Z") });
    await mkReceipt({ ownerId: owner.id, reportId: report.id });
    await db.auditLog.create({
      data: { actorId: approver.id, action: "report.approve", targetType: "ExpenseReport", targetId: report.id, detail: {} },
    });

    const result = await getAuditYear(2033);
    const row = result.reports.find((r) => r.id === report.id)!;
    expect(row.approverName).toBe(approver.displayName);
  });

  it("renders 'Automatic (policy)' as approverName for a report.auto_approved AuditLog entry (Plan 12: policy decided, not a person)", async () => {
    const owner = await mkUser("owner-auto-approved");
    const report = await mkReport({
      ownerId: owner.id,
      status: ReportStatus.APPROVED,
      decidedAt: new Date("2033-06-01T00:00:00Z"),
    });
    await mkReceipt({ ownerId: owner.id, reportId: report.id });
    await db.auditLog.create({
      data: {
        actorId: null,
        action: "report.auto_approved",
        targetType: "ExpenseReport",
        targetId: report.id,
        detail: { thresholdCad: 50, totalCad: 12.34 },
      },
    });

    const result = await getAuditYear(2033);
    const row = result.reports.find((r) => r.id === report.id)!;
    expect(row.approverName).toBe("Automatic (policy)");
  });

  it("carries paidAt/paidByName/sageExportedAt through", async () => {
    const owner = await mkUser("owner-paid");
    const payer = await mkUser("payer", { role: Role.FINANCE });
    const report = await mkReport({
      ownerId: owner.id,
      status: ReportStatus.APPROVED,
      decidedAt: new Date("2034-02-01T00:00:00Z"),
      sageExportedAt: new Date("2034-02-02T00:00:00Z"),
      paidAt: new Date("2034-02-05T00:00:00Z"),
      paidById: payer.id,
    });
    await mkReceipt({ ownerId: owner.id, reportId: report.id });

    const result = await getAuditYear(2034);
    const row = result.reports.find((r) => r.id === report.id)!;
    expect(row.paidByName).toBe(payer.displayName);
    expect(row.paidAt).not.toBeNull();
    expect(row.sageExportedAt).not.toBeNull();
  });
});

describe("getAuditYearOptions", () => {
  it("returns a bounded, non-empty array including the current year", async () => {
    const years = await getAuditYearOptions();
    expect(years.length).toBeGreaterThan(0);
    expect(years).toContain(new Date().getUTCFullYear());
  });
});

describe("getAuditReportDetail", () => {
  it("returns null for an unknown id (existence-hiding)", async () => {
    expect(await getAuditReportDetail("does-not-exist")).toBeNull();
  });

  it("returns null for a report that hasn't been decided yet (DRAFT/SUBMITTED)", async () => {
    const owner = await mkUser("owner-not-decided");
    const draft = await mkReport({ ownerId: owner.id, status: ReportStatus.DRAFT });
    const submitted = await mkReport({ ownerId: owner.id, status: ReportStatus.SUBMITTED });
    expect(await getAuditReportDetail(draft.id)).toBeNull();
    expect(await getAuditReportDetail(submitted.id)).toBeNull();
  });

  it("includes scan fields, taxes, image URL per receipt, and the report's AuditLog entries; excludes banking fields", async () => {
    const owner = await mkUser("owner-detail");
    const approver = await mkUser("approver-detail");
    const category = await mkCategory("detail");
    const report = await mkReport({ ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2035-01-01T00:00:00Z") });
    const receipt = await db.receipt.create({
      data: {
        imagePath: "/nonexistent.jpg",
        source: ReceiptSource.WEB,
        ownerId: owner.id,
        entityId: await defaultEntityId(),
        reportId: report.id,
        categoryId: category.id,
        merchant: "Detail Merchant",
        merchantNormalized: "Detail",
        currency: "CAD",
        total: "113.00",
        homeAmount: "113.00",
        jurisdiction: "ON",
        reason: "Client visit",
        purchaseDate: new Date("2035-01-01"),
        taxes: { create: [{ type: "HST", amount: "13.00", homeAmount: "13.00", reclaimable: true, rate: "0.13" }] },
      },
    });
    await db.auditLog.create({
      data: { actorId: owner.id, action: "report.submit", targetType: "ExpenseReport", targetId: report.id, detail: { note: "submitted" } },
    });
    await db.auditLog.create({
      data: { actorId: approver.id, action: "report.approve", targetType: "ExpenseReport", targetId: report.id, detail: { decision: "APPROVED" } },
    });

    const detail = await getAuditReportDetail(report.id);
    expect(detail).not.toBeNull();
    expect(detail!.owner).toEqual({ displayName: owner.displayName, email: owner.email });
    expect(detail!.receipts).toHaveLength(1);
    const r = detail!.receipts[0];
    expect(r).toMatchObject({
      id: receipt.id,
      merchant: "Detail Merchant",
      merchantNormalized: "Detail",
      jurisdiction: "ON",
      currency: "CAD",
      total: "113",
      homeAmount: "113",
      reason: "Client visit",
      scanStatus: "PENDING",
      categoryName: category.name,
      imageUrl: `/api/receipts/${receipt.id}/image`,
    });
    expect(r.taxes).toEqual([
      expect.objectContaining({ type: "HST", amount: "13", homeAmount: "13", reclaimable: true, rate: "0.13" }),
    ]);

    expect(detail!.auditLog.map((l) => l.action)).toEqual(expect.arrayContaining(["report.submit", "report.approve"]));
    const approveLog = detail!.auditLog.find((l) => l.action === "report.approve")!;
    expect(approveLog.actorName).toBe(approver.displayName);

    // NO banking data anywhere on any audit surface.
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toMatch(/transitNumber|institutionNumber|accountNumber|chequeImagePath|BankingInfo/i);
  });

  it("includes a receipt.recategorize entry (Receipt-targeted, not ExpenseReport-targeted) with from/to names, for a recategorize on this decided report", async () => {
    const owner = await mkUser("owner-recat");
    const finance = await mkUser("finance-recat", { role: Role.FINANCE });
    const from = await mkCategory("recat-from");
    const to = await mkCategory("recat-to");
    const report = await mkReport({ ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2036-01-01T00:00:00Z") });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, categoryId: from.id });

    await recategorizeReceipt(finance.id, receipt.id, to.id);

    const detail = await getAuditReportDetail(report.id);
    expect(detail).not.toBeNull();
    // The page shows the new category live via receipts[].categoryName...
    expect(detail!.receipts[0].categoryName).toBe(to.name);
    // ...and the audit trail must also show the change record that produced it, even though
    // recategorizeReceipt's AuditLog row is targetType "Receipt", not "ExpenseReport".
    const recatLog = detail!.auditLog.find((l) => l.action === "receipt.recategorize");
    expect(recatLog).toBeDefined();
    expect(recatLog!.actorName).toBe(finance.displayName);
    expect(recatLog!.detail).toEqual({
      fromCategoryId: from.id,
      fromCategoryName: from.name,
      toCategoryId: to.id,
      toCategoryName: to.name,
      postExport: false,
    });
  });

  it("M6: masks PII / strips error bodies in the auditor-facing detail", async () => {
    const owner = await mkUser("owner-redact");
    const report = await mkReport({ ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2037-01-01T00:00:00Z") });
    await db.auditLog.create({
      data: {
        actorId: null,
        action: "report.notify_failed",
        targetType: "ExpenseReport",
        targetId: report.id,
        detail: { to: "boss@corp.com", subject: "report-decided", error: "SMTP2GO 401: bad api key secret" },
      },
    });

    const detail = await getAuditReportDetail(report.id);
    const log = detail!.auditLog.find((l) => l.action === "report.notify_failed")!;
    expect(log.detail).toEqual({ to: "b***@corp.com", subject: "report-decided", error: "[redacted]" });
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain("boss@corp.com");
    expect(serialized).not.toContain("bad api key");
  });
});

describe("/api/audit/year role gating", () => {
  it("403s an EMPLOYEE", async () => {
    mockedAuth.mockResolvedValue(session(Role.EMPLOYEE) as never);
    const res = await auditYearGET(req("/api/audit/year"));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });

  it("allows AUDITOR, FINANCE, and ADMIN through", async () => {
    mockedAuth.mockResolvedValue(session(Role.AUDITOR) as never);
    expect((await auditYearGET(req("/api/audit/year?year=2031"))).status).toBe(200);
    mockedAuth.mockResolvedValue(session(Role.FINANCE) as never);
    expect((await auditYearGET(req("/api/audit/year?year=2031"))).status).toBe(200);
    mockedAuth.mockResolvedValue(session(Role.ADMIN) as never);
    expect((await auditYearGET(req("/api/audit/year?year=2031"))).status).toBe(200);
  });

  it("returns getAuditYear's shape", async () => {
    mockedAuth.mockResolvedValue(session(Role.AUDITOR) as never);
    const res = await auditYearGET(req("/api/audit/year?year=2031"));
    const json = await res.json();
    expect(json).toEqual(
      expect.objectContaining({
        summary: expect.objectContaining({ reportCount: expect.any(Number), byStatus: expect.any(Object), totalCad: expect.any(String) }),
        reports: expect.any(Array),
      })
    );
  });

  it("rejects a malformed year", async () => {
    mockedAuth.mockResolvedValue(session(Role.AUDITOR) as never);
    const res = await auditYearGET(req("/api/audit/year?year=31"));
    expect(res.status).toBe(400);
  });
});

describe("AUDITOR fails finance/admin gates; banking access is unchanged", () => {
  it("403s AUDITOR on the finance ITC route", async () => {
    mockedAuth.mockResolvedValue(session(Role.AUDITOR) as never);
    const res = await itcGET(req("/api/finance/itc"));
    expect(res.status).toBe(403);
  });

  it("403s AUDITOR on the admin users route", async () => {
    mockedAuth.mockResolvedValue(session(Role.AUDITOR) as never);
    const res = await adminUsersGET();
    expect(res.status).toBe(403);
  });

  it("canAccessBanking still denies a non-owner AUDITOR (Plan 8 Task 3 must not touch banking access)", () => {
    expect(canAccessBanking("owner-1", { id: "auditor-1", role: "AUDITOR" })).toBe(false);
    expect(canAccessBanking("owner-1", { id: "owner-1", role: "AUDITOR" })).toBe(true); // still true only via ownership
  });
});
