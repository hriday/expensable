import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReportStatus, Role } from "@prisma/client";
import { setReportPaid } from "@/lib/payments";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, role: Role = Role.EMPLOYEE) {
  return db.user.create({
    data: {
      entraOid: `paid-${tag}-${Date.now()}-${Math.random()}`,
      email: `paid-${tag}-${Date.now()}-${Math.random()}@paid.test`,
      displayName: tag,
      role,
    },
  });
}

async function mkReport(opts: {
  ownerTag: string;
  status?: ReportStatus;
  sageExportedAt?: Date | null;
  paidAt?: Date | null;
  paidById?: string | null;
}) {
  const owner = await mkUser(opts.ownerTag);
  const report = await db.expenseReport.create({
    data: {
      name: `paid-report-${opts.ownerTag}-${Math.random()}`,
      ownerId: owner.id,
      status: opts.status ?? ReportStatus.APPROVED,
      sageExportedAt: "sageExportedAt" in opts ? opts.sageExportedAt! : new Date("2031-05-01"),
      paidAt: opts.paidAt ?? null,
      paidById: opts.paidById ?? null,
    },
  });
  return { owner, report };
}

describe("setReportPaid", () => {
  it("marks an APPROVED + exported report paid: sets paidAt/paidById and audits report.paid", async () => {
    const finance = await mkUser("finance-happy", Role.FINANCE);
    const { report } = await mkReport({ ownerTag: "owner-happy" });

    const before = new Date();
    const result = await setReportPaid(finance.id, report.id, true);
    expect(result.paidAt).not.toBeNull();
    expect(result.paidAt!.getTime()).toBeGreaterThanOrEqual(before.getTime());

    const dbReport = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(dbReport.paidAt).not.toBeNull();
    expect(dbReport.paidById).toBe(finance.id);

    const log = await db.auditLog.findFirst({ where: { targetId: report.id, action: "report.paid" } });
    expect(log).not.toBeNull();
    expect(log!.actorId).toBe(finance.id);
    expect(log!.detail).toEqual({ reportId: report.id });
  });

  it("rejects marking a SUBMITTED (not yet approved) report paid with /not eligible|already/", async () => {
    const finance = await mkUser("finance-submitted", Role.FINANCE);
    const { report } = await mkReport({ ownerTag: "owner-submitted", status: ReportStatus.SUBMITTED, sageExportedAt: null });

    await expect(setReportPaid(finance.id, report.id, true)).rejects.toThrow(/not eligible|already/);

    const dbReport = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(dbReport.paidAt).toBeNull();
  });

  it("rejects marking an APPROVED but never-exported report paid with /not eligible|already/", async () => {
    const finance = await mkUser("finance-unexported", Role.FINANCE);
    const { report } = await mkReport({ ownerTag: "owner-unexported", sageExportedAt: null });

    await expect(setReportPaid(finance.id, report.id, true)).rejects.toThrow(/not eligible|already/);

    const dbReport = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(dbReport.paidAt).toBeNull();
  });

  it("rejects double-marking an already-paid report with /not eligible|already/", async () => {
    const finance = await mkUser("finance-double", Role.FINANCE);
    const { report } = await mkReport({ ownerTag: "owner-double" });

    const first = await setReportPaid(finance.id, report.id, true);
    expect(first.paidAt).not.toBeNull();

    await expect(setReportPaid(finance.id, report.id, true)).rejects.toThrow(/not eligible|already/);
  });

  it("unmarks a paid report: clears paidAt/paidById and audits report.unpaid", async () => {
    const finance = await mkUser("finance-unpaid", Role.FINANCE);
    const otherFinance = await mkUser("finance-unpaid-marker", Role.FINANCE);
    const { report } = await mkReport({
      ownerTag: "owner-unpaid",
      paidAt: new Date("2031-05-02"),
      paidById: otherFinance.id,
    });

    const result = await setReportPaid(finance.id, report.id, false);
    expect(result.paidAt).toBeNull();

    const dbReport = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(dbReport.paidAt).toBeNull();
    expect(dbReport.paidById).toBeNull();

    const log = await db.auditLog.findFirst({ where: { targetId: report.id, action: "report.unpaid" } });
    expect(log).not.toBeNull();
    expect(log!.actorId).toBe(finance.id);
    expect(log!.detail).toEqual({ reportId: report.id });
  });

  it("rejects unmarking a report that was never paid with /not eligible|already/", async () => {
    const finance = await mkUser("finance-unmark-unpaid", Role.FINANCE);
    const { report } = await mkReport({ ownerTag: "owner-unmark-unpaid" });

    await expect(setReportPaid(finance.id, report.id, false)).rejects.toThrow(/not eligible|already/);
  });

  it("rejects an unknown report id with /not eligible|already/", async () => {
    const finance = await mkUser("finance-unknown", Role.FINANCE);
    await expect(setReportPaid(finance.id, "does-not-exist", true)).rejects.toThrow(/not eligible|already/);
  });

  // M3 (Plan 23 batch 5): a FINANCE user whose own report was legitimately approved+exported
  // must not be able to mark (or unmark) it paid themselves — no self-dealing, mirrored from
  // recategorizeReceipt/reassignReceiptEntity's owner-first ordering.
  it("rejects a FINANCE actor marking their own report paid, even though it's eligible", async () => {
    const financeOwner = await mkUser("finance-self", Role.FINANCE);
    const report = await db.expenseReport.create({
      data: {
        name: `paid-report-self-${Math.random()}`,
        ownerId: financeOwner.id,
        status: ReportStatus.APPROVED,
        sageExportedAt: new Date("2031-05-01"),
      },
    });

    await expect(setReportPaid(financeOwner.id, report.id, true)).rejects.toThrow(/cannot mark your own report paid/);

    const dbReport = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(dbReport.paidAt).toBeNull();

    // Other db test files (e.g. tests/db/email-job.test.ts) do a blanket
    // `db.user.deleteMany({ where: { role: Role.FINANCE } })` to reset FINANCE users between
    // their own scenarios — a leftover FINANCE-role owner still attached to an ExpenseReport
    // trips that deleteMany's FK constraint. Clean up the same way decide.test.ts's
    // demoteFinanceOwner() does for the equivalent self-approval scenario.
    await db.expenseReport.delete({ where: { id: report.id } });
    await db.user.update({ where: { id: financeOwner.id }, data: { role: Role.EMPLOYEE } });
  });

  it("rejects the owner unmarking their own already-paid report too", async () => {
    const financeOwner = await mkUser("finance-self-unmark", Role.FINANCE);
    const otherFinance = await mkUser("finance-self-unmark-marker", Role.FINANCE);
    const report = await db.expenseReport.create({
      data: {
        name: `paid-report-self-unmark-${Math.random()}`,
        ownerId: financeOwner.id,
        status: ReportStatus.APPROVED,
        sageExportedAt: new Date("2031-05-01"),
        paidAt: new Date("2031-05-02"),
        paidById: otherFinance.id,
      },
    });

    await expect(setReportPaid(financeOwner.id, report.id, false)).rejects.toThrow(/cannot mark your own report paid/);

    const dbReport = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(dbReport.paidAt).not.toBeNull();

    // See the cleanup comment in the test above.
    await db.expenseReport.delete({ where: { id: report.id } });
    await db.user.update({ where: { id: financeOwner.id }, data: { role: Role.EMPLOYEE } });
  });

  it("under concurrent mark-paid, exactly one call succeeds and the report is stamped/audited once", async () => {
    const finance = await mkUser("finance-race", Role.FINANCE);
    const { report } = await mkReport({ ownerTag: "owner-race" });

    const results = await Promise.allSettled([
      setReportPaid(finance.id, report.id, true),
      setReportPaid(finance.id, report.id, true),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason.message).toMatch(/not eligible|already/);

    const final = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(final.paidAt).not.toBeNull();

    const audits = await db.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.paid" },
    });
    expect(audits).toHaveLength(1);
  });
});
