import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, ScanStatus } from "@prisma/client";
import {
  createReport,
  updateReport,
  setReportReceipts,
  listMyReports,
  getReportForUser,
  reopenReport,
  deleteReport,
  submitReport,
} from "@/lib/reports";
import { decideReport } from "@/lib/approvals";
import { defaultEntityId } from "@/lib/dimensions";
import { db as libDb } from "@/lib/db";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

let defaultCategoryId: string | null = null;
async function ensureDefaultCategory(): Promise<string> {
  if (!defaultCategoryId) {
    const category = await db.category.create({
      data: { name: `rp-default-category-${Date.now()}-${Math.random()}`, description: "test category" },
    });
    defaultCategoryId = category.id;
  }
  return defaultCategoryId;
}

async function mkUser(tag: string, overrides: Record<string, unknown> = {}) {
  return db.user.create({
    data: {
      entraOid: `rp-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@rp.test`,
      displayName: tag,
      ...overrides,
    },
  });
}

async function mkReceipt(ownerId: string, overrides: Record<string, unknown> = {}) {
  return db.receipt.create({
    data: { ownerId, imagePath: "/nonexistent.jpg", source: ReceiptSource.WEB, entityId: await defaultEntityId(), ...overrides },
  });
}

describe("createReport", () => {
  it("creates a DRAFT report owned by the actor and writes a report.create audit row", async () => {
    const owner = await mkUser("owner1");

    const report = await createReport(owner.id, { name: "July Travel" });

    expect(report.name).toBe("July Travel");
    expect(report.ownerId).toBe(owner.id);
    expect(report.status).toBe(ReportStatus.DRAFT);

    const audit = await db.auditLog.findFirst({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.create" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.actorId).toBe(owner.id);
  });
});

describe("updateReport", () => {
  it("lets the owner rename a DRAFT report and writes a report.update audit row", async () => {
    const owner = await mkUser("owner2");
    const report = await createReport(owner.id, { name: "Old Name" });

    const updated = await updateReport(owner.id, report.id, { name: "New Name" });

    expect(updated.name).toBe("New Name");
    const audit = await db.auditLog.findFirst({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.update" },
    });
    expect(audit).not.toBeNull();
  });

  it("rejects updates from a non-owner", async () => {
    const owner = await mkUser("owner3");
    const other = await mkUser("other3");
    const report = await createReport(owner.id, { name: "Mine" });

    await expect(updateReport(other.id, report.id, { name: "Hacked" })).rejects.toThrow(/not allowed/);
  });

  it("blocks updates once the report has been submitted", async () => {
    const owner = await mkUser("owner4");
    const report = await db.expenseReport.create({
      data: { name: "Submitted", ownerId: owner.id, status: ReportStatus.SUBMITTED },
    });

    await expect(updateReport(owner.id, report.id, { name: "Nope" })).rejects.toThrow(/locked/);
  });
});

describe("setReportReceipts", () => {
  it("adds an unfiled SCANNED receipt owned by the actor", async () => {
    const owner = await mkUser("owner5");
    const report = await createReport(owner.id, { name: "R5" });
    const receipt = await mkReceipt(owner.id, { scanStatus: ScanStatus.SCANNED });

    await setReportReceipts(owner.id, report.id, { add: [receipt.id] });

    const filed = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(filed.reportId).toBe(report.id);
  });

  it("rejects adding a receipt that is not scanned", async () => {
    const owner = await mkUser("owner6");
    const report = await createReport(owner.id, { name: "R6" });
    const receipt = await mkReceipt(owner.id, { scanStatus: ScanStatus.PENDING });

    await expect(setReportReceipts(owner.id, report.id, { add: [receipt.id] })).rejects.toThrow(/not scanned/);

    const unfiled = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(unfiled.reportId).toBeNull();
  });

  it("rejects adding a receipt owned by someone else", async () => {
    const owner = await mkUser("owner7");
    const other = await mkUser("other7");
    const report = await createReport(owner.id, { name: "R7" });
    const receipt = await mkReceipt(other.id, { scanStatus: ScanStatus.SCANNED });

    await expect(setReportReceipts(owner.id, report.id, { add: [receipt.id] })).rejects.toThrow();

    const unfiled = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(unfiled.reportId).toBeNull();
  });

  it("rejects setReportReceipts from a non-owner of the report", async () => {
    const owner = await mkUser("owner7b");
    const other = await mkUser("other7b");
    const report = await createReport(owner.id, { name: "R7b" });

    await expect(setReportReceipts(other.id, report.id, { add: [] })).rejects.toThrow(/not allowed/);
  });

  it("rejects re-filing a receipt already filed on another report (atomic backstop)", async () => {
    const owner = await mkUser("owner7d");
    const reportA = await createReport(owner.id, { name: "R7dA" });
    const reportB = await createReport(owner.id, { name: "R7dB" });
    const receipt = await mkReceipt(owner.id, { scanStatus: ScanStatus.SCANNED });

    await setReportReceipts(owner.id, reportA.id, { add: [receipt.id] });

    await expect(setReportReceipts(owner.id, reportB.id, { add: [receipt.id] })).rejects.toThrow();

    const filed = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(filed.reportId).toBe(reportA.id);
  });

  it("blocks filing once the report is no longer DRAFT", async () => {
    const owner = await mkUser("owner7c");
    const report = await db.expenseReport.create({
      data: { name: "Submitted7c", ownerId: owner.id, status: ReportStatus.SUBMITTED },
    });
    const receipt = await mkReceipt(owner.id, { scanStatus: ScanStatus.SCANNED });

    await expect(setReportReceipts(owner.id, report.id, { add: [receipt.id] })).rejects.toThrow(/locked/);
  });

  it("removes a receipt from the report", async () => {
    const owner = await mkUser("owner8");
    const report = await createReport(owner.id, { name: "R8" });
    const receipt = await mkReceipt(owner.id, { scanStatus: ScanStatus.SCANNED, reportId: report.id });

    await setReportReceipts(owner.id, report.id, { remove: [receipt.id] });

    const unfiled = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(unfiled.reportId).toBeNull();
  });

  it("only removes receipts that belong to this report", async () => {
    const owner = await mkUser("owner9");
    const reportA = await createReport(owner.id, { name: "R9a" });
    const reportB = await createReport(owner.id, { name: "R9b" });
    const receipt = await mkReceipt(owner.id, { scanStatus: ScanStatus.SCANNED, reportId: reportA.id });

    await setReportReceipts(owner.id, reportB.id, { remove: [receipt.id] });

    const stillFiled = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(stillFiled.reportId).toBe(reportA.id);
  });
});

describe("listMyReports", () => {
  it("lists newest first with receipt count and homeAmount-preferring totals", async () => {
    const owner = await mkUser("owner10");
    const reportOld = await createReport(owner.id, { name: "Older" });
    await new Promise((r) => setTimeout(r, 5));
    const reportNew = await createReport(owner.id, { name: "Newer" });

    await mkReceipt(owner.id, { reportId: reportNew.id, total: "100.00", homeAmount: "135.00" });
    await mkReceipt(owner.id, { reportId: reportNew.id, total: "20.00" });

    const list = await listMyReports(owner.id);
    const ids = list.map((r) => r.id);
    expect(ids.indexOf(reportNew.id)).toBeLessThan(ids.indexOf(reportOld.id));

    const found = list.find((r) => r.id === reportNew.id)!;
    expect(found.receiptCount).toBe(2);
    expect(found.total).toBeCloseTo(155.0);
  });

  it("never includes paidAt/paidById, even for a report that is actually marked paid", async () => {
    const owner = await mkUser("owner-paid-leak");
    const finance = await mkUser("finance-paid-leak", { role: "FINANCE" });
    const report = await createReport(owner.id, { name: "Paid Leak Check" });
    await db.expenseReport.update({
      where: { id: report.id },
      data: {
        status: ReportStatus.APPROVED,
        sageExportedAt: new Date(),
        paidAt: new Date(),
        paidById: finance.id,
      },
    });

    const list = await listMyReports(owner.id);
    const found = list.find((r) => r.id === report.id)!;
    expect(found).toBeDefined();
    expect(found).not.toHaveProperty("paidAt");
    expect(found).not.toHaveProperty("paidById");
  });
});

describe("deleteReport", () => {
  it("lets the owner delete a never-submitted DRAFT: receipts return unfiled, the report is gone, and a report.delete audit row is written", async () => {
    const owner = await mkUser("owner16");
    const report = await createReport(owner.id, { name: "Never Submitted" });
    const receipt = await mkReceipt(owner.id, { scanStatus: ScanStatus.SCANNED, reportId: report.id });

    await deleteReport(owner.id, report.id);

    const gone = await db.expenseReport.findUnique({ where: { id: report.id } });
    expect(gone).toBeNull();

    const unfiled = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(unfiled.reportId).toBeNull();

    const audit = await db.auditLog.findFirst({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.delete" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.actorId).toBe(owner.id);
    expect(audit?.detail).toEqual({ status: ReportStatus.DRAFT, receiptCount: 1, name: "Never Submitted" });
  });

  it("(a) lets the owner delete a SUBMITTED report: receipts return unfiled, the report is gone, and the audit row's status is SUBMITTED", async () => {
    const manager = await mkUser("manager-sub-a");
    const owner = await mkUser("owner-sub-a", { managerId: manager.id });
    const categoryId = await ensureDefaultCategory();
    const report = await createReport(owner.id, { name: "Submitted Delete" });
    const receipt = await mkReceipt(owner.id, {
      reportId: report.id,
      scanStatus: ScanStatus.SCANNED,
      categoryId,
      reason: "conference",
    });

    const submitted = await submitReport(owner.id, report.id);
    expect(submitted.status).toBe(ReportStatus.SUBMITTED);

    await deleteReport(owner.id, report.id);

    const gone = await db.expenseReport.findUnique({ where: { id: report.id } });
    expect(gone).toBeNull();

    const unfiled = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(unfiled.reportId).toBeNull();

    const audit = await db.auditLog.findFirst({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.delete" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.detail).toEqual({ status: ReportStatus.SUBMITTED, receiptCount: 1, name: "Submitted Delete" });
  });

  it("(b) lets the owner delete a REJECTED report — gone, receipts unfiled", async () => {
    const manager = await mkUser("manager-rej-b");
    const owner = await mkUser("owner-rej-b", { managerId: manager.id });
    const categoryId = await ensureDefaultCategory();
    const report = await createReport(owner.id, { name: "Rejected Delete" });
    const receipt = await mkReceipt(owner.id, {
      reportId: report.id,
      scanStatus: ScanStatus.SCANNED,
      categoryId,
      reason: "client dinner",
    });

    await submitReport(owner.id, report.id);
    const decided = await decideReport(manager, report.id, { decision: "REJECTED", comment: "needs a receipt" });
    expect(decided.status).toBe(ReportStatus.REJECTED);

    await deleteReport(owner.id, report.id);

    const gone = await db.expenseReport.findUnique({ where: { id: report.id } });
    expect(gone).toBeNull();

    const unfiled = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(unfiled.reportId).toBeNull();
  });

  it("lets the owner delete a reopened-rejected DRAFT (submittedAt survives reopen, but status alone now governs eligibility)", async () => {
    const manager = await mkUser("manager17");
    const owner = await mkUser("owner17", { managerId: manager.id });
    const categoryId = await ensureDefaultCategory();
    const report = await createReport(owner.id, { name: "Rejected Then Reopened" });
    await mkReceipt(owner.id, {
      reportId: report.id,
      scanStatus: ScanStatus.SCANNED,
      categoryId,
      reason: "client dinner",
    });

    const submitted = await submitReport(owner.id, report.id);
    expect(submitted.status).toBe(ReportStatus.SUBMITTED);
    expect(submitted.submittedAt).not.toBeNull();

    const decided = await decideReport(manager, report.id, { decision: "REJECTED", comment: "needs a receipt" });
    expect(decided.status).toBe(ReportStatus.REJECTED);

    const reopened = await reopenReport(owner.id, report.id);
    expect(reopened.status).toBe(ReportStatus.DRAFT);
    // reopenReport (see src/lib/reports.ts) only ever writes { status: DRAFT } — it never
    // touches submittedAt — so the original submit timestamp from above survives reopen.
    // Plan 11's deleteDraftReport keyed its permanence check on submittedAt !== null, which
    // would have rejected this; Plan 14's deleteReport drops that condition entirely, so a
    // reopened-rejected DRAFT (status alone) is now deletable like any other DRAFT.
    expect(reopened.submittedAt).not.toBeNull();
    expect(reopened.submittedAt).toEqual(submitted.submittedAt);

    await deleteReport(owner.id, report.id);

    const gone = await db.expenseReport.findUnique({ where: { id: report.id } });
    expect(gone).toBeNull();
  });

  it("(d) hides existence from a non-owner EMPLOYEE with /not found/", async () => {
    const owner = await mkUser("owner18");
    const other = await mkUser("other18");
    const report = await createReport(owner.id, { name: "Mine18" });

    await expect(deleteReport(other.id, report.id)).rejects.toThrow(/not found/);
    const stillThere = await db.expenseReport.findUnique({ where: { id: report.id } });
    expect(stillThere).not.toBeNull();
  });

  it("(d) hides existence from FINANCE with /not found/ — delete is owner-only, no finance path", async () => {
    const owner = await mkUser("owner19");
    const finance = await mkUser("finance19", { role: "FINANCE" });
    const report = await createReport(owner.id, { name: "Mine19" });

    await expect(deleteReport(finance.id, report.id)).rejects.toThrow(/not found/);
  });

  it("(d) hides existence from ADMIN with /not found/ — delete is owner-only, no admin path", async () => {
    const owner = await mkUser("owner20");
    const admin = await mkUser("admin20", { role: "ADMIN" });
    const report = await createReport(owner.id, { name: "Mine20" });

    await expect(deleteReport(admin.id, report.id)).rejects.toThrow(/not found/);
  });

  it("(d) hides existence from the report's own approver (manager) with /not found/ — delete is owner-only, no approver path", async () => {
    const manager = await mkUser("manager-approver-d");
    const owner = await mkUser("owner-approver-d", { managerId: manager.id });
    const report = await db.expenseReport.create({
      data: { name: "MineApproverD", ownerId: owner.id, status: ReportStatus.SUBMITTED, submittedAt: new Date() },
    });

    await expect(deleteReport(manager.id, report.id)).rejects.toThrow(/not found/);
    const stillThere = await db.expenseReport.findUnique({ where: { id: report.id } });
    expect(stillThere).not.toBeNull();
  });

  it("(c) refuses to delete an APPROVED report with /locked/, leaving it fully intact (transaction rolled back, receipts still filed, no audit row)", async () => {
    const owner = await mkUser("owner22");
    const categoryId = await ensureDefaultCategory();
    const report = await db.expenseReport.create({
      data: {
        name: "Approved22",
        ownerId: owner.id,
        status: ReportStatus.APPROVED,
        submittedAt: new Date(),
        decidedAt: new Date(),
      },
    });
    const receipt = await mkReceipt(owner.id, { reportId: report.id, categoryId, reason: "x" });

    await expect(deleteReport(owner.id, report.id)).rejects.toThrow(/locked/);

    const stillThere = await db.expenseReport.findUnique({ where: { id: report.id } });
    expect(stillThere).not.toBeNull();
    expect(stillThere?.status).toBe(ReportStatus.APPROVED);

    // Nothing detached — the receipt.updateMany inside the same transaction rolled back
    // along with everything else.
    const stillFiled = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(stillFiled.reportId).toBe(report.id);

    const audit = await db.auditLog.findFirst({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.delete" },
    });
    expect(audit).toBeNull();
  });

  it("(e) under a concurrent approve-vs-delete race, exactly one of {approve, delete} wins and leaves consistent state, with exactly one audit row of the winning kind", async () => {
    const manager = await mkUser("manager23");
    const owner = await mkUser("owner23", { managerId: manager.id });
    const categoryId = await ensureDefaultCategory();
    const report = await createReport(owner.id, { name: "Race23" });
    const receipt = await mkReceipt(owner.id, {
      reportId: report.id,
      scanStatus: ScanStatus.SCANNED,
      categoryId,
      reason: "conference",
    });
    const submitted = await submitReport(owner.id, report.id);
    expect(submitted.status).toBe(ReportStatus.SUBMITTED);

    // Both decideReport and deleteReport read/write through the same @/lib/db singleton
    // (imported inside src/lib/reports.ts and src/lib/approvals.ts) that this test also
    // imports as libDb — that pool can be cold at this point in the file, which would
    // otherwise let the two "concurrent" calls below fully serialize instead of racing. Two
    // warm connections are enough to get both ready. Deliberately not $disconnect()-ed
    // afterward — see tests/db/recategorize.test.ts's/tests/db/reassign-entity.test.ts's
    // identical warm-up for why tearing the shared singleton down here can break later,
    // unrelated test files.
    await Promise.all([libDb.$queryRaw`SELECT 1`, libDb.$queryRaw`SELECT 1`]);

    const results = await Promise.allSettled([
      decideReport(manager, report.id, { decision: "APPROVED" }),
      deleteReport(owner.id, report.id),
    ]);
    const [approveResult, deleteResult] = results;

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);

    const approveAudits = await db.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.approve" },
    });
    const deleteAudits = await db.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.delete" },
    });

    if (approveResult.status === "fulfilled") {
      // approve won the race: the report must exist as APPROVED with its receipt still
      // attached, and the delete attempt must have been rejected as locked (the atomic
      // conditional deleteMany inside deleteReport matched zero rows once approve's
      // transaction had already flipped status to APPROVED).
      expect((deleteResult as PromiseRejectedResult).reason.message).toMatch(/locked/);

      const stillThere = await db.expenseReport.findUnique({ where: { id: report.id } });
      expect(stillThere?.status).toBe(ReportStatus.APPROVED);

      const stillFiled = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
      expect(stillFiled.reportId).toBe(report.id);

      expect(approveAudits).toHaveLength(1);
      expect(deleteAudits).toHaveLength(0);
    } else {
      // delete won the race: the report is gone, its receipt is back unfiled, and the
      // approve attempt must have been rejected.
      expect(deleteResult.status).toBe("fulfilled");
      expect(approveResult.status).toBe("rejected");

      const gone = await db.expenseReport.findUnique({ where: { id: report.id } });
      expect(gone).toBeNull();

      const unfiled = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
      expect(unfiled.reportId).toBeNull();

      expect(deleteAudits).toHaveLength(1);
      expect(approveAudits).toHaveLength(0);
    }
  });
});

describe("getReportForUser", () => {
  it("allows the owner", async () => {
    const owner = await mkUser("owner11");
    const report = await createReport(owner.id, { name: "R11" });

    const found = await getReportForUser({ id: owner.id, role: "EMPLOYEE" }, report.id);
    expect(found?.id).toBe(report.id);
  });

  it("allows FINANCE and ADMIN regardless of ownership", async () => {
    const owner = await mkUser("owner12");
    const finance = await mkUser("finance12", { role: "FINANCE" });
    const admin = await mkUser("admin12", { role: "ADMIN" });
    const report = await createReport(owner.id, { name: "R12" });

    expect(await getReportForUser({ id: finance.id, role: "FINANCE" }, report.id)).not.toBeNull();
    expect(await getReportForUser({ id: admin.id, role: "ADMIN" }, report.id)).not.toBeNull();
  });

  it("allows the owner's manager (resolved approver) once the report is submitted", async () => {
    const manager = await mkUser("manager13");
    const owner = await mkUser("owner13", { managerId: manager.id });
    const report = await createReport(owner.id, { name: "R13" });
    await mkReceipt(owner.id, {
      reportId: report.id,
      scanStatus: ScanStatus.SCANNED,
      reason: "x",
      categoryId: await ensureDefaultCategory(),
      total: "5.00",
    });
    await submitReport(owner.id, report.id);

    const found = await getReportForUser({ id: manager.id, role: "EMPLOYEE" }, report.id);
    expect(found?.id).toBe(report.id);
  });

  // L2 (Plan 23 batch 5): a DRAFT report is the owner's private, unsubmitted work-in-progress
  // — the manager must NOT be able to read it via the report id alone before it's submitted
  // (the pre-fix behaviour the test above used to exercise, before it was updated to submit
  // the report first).
  it("does NOT allow the owner's manager to read a still-DRAFT report", async () => {
    const manager = await mkUser("manager13draft");
    const owner = await mkUser("owner13draft", { managerId: manager.id });
    const report = await createReport(owner.id, { name: "R13draft" });

    expect(await getReportForUser({ id: manager.id, role: "EMPLOYEE" }, report.id)).toBeNull();
  });

  it("returns null for an unrelated employee", async () => {
    const owner = await mkUser("owner14");
    const stranger = await mkUser("stranger14");
    const report = await createReport(owner.id, { name: "R14" });

    expect(await getReportForUser({ id: stranger.id, role: "EMPLOYEE" }, report.id)).toBeNull();
  });

  it("returns null for a non-existent report", async () => {
    const owner = await mkUser("owner15");
    expect(await getReportForUser({ id: owner.id, role: "EMPLOYEE" }, "nonexistent-id")).toBeNull();
  });

  // Plan 14 (dual approval) fix round 1: this grant (isSecondApprover in
  // src/lib/reports.ts) shipped in Task 2 without its own test — added here per fix-round
  // review. Rows are built directly (status/firstApprovedById set by hand) so each boundary
  // is exact, mirroring the equivalent canAccessReceiptAsApprover tests in
  // tests/db/receipt-image-access.test.ts.
  describe("Plan 14: second-approver (dual approval) grant", () => {
    it("grants the grand-manager access to a pending-second report", async () => {
      const grandManager = await mkUser("gm-report-grant");
      const manager = await mkUser("mgr-report-grant", { managerId: grandManager.id });
      const owner = await mkUser("owner-report-grant", { managerId: manager.id });
      const report = await db.expenseReport.create({
        data: { name: "R-pending-second", ownerId: owner.id, status: ReportStatus.SUBMITTED, firstApprovedById: manager.id, firstApprovedAt: new Date() },
      });

      const found = await getReportForUser({ id: grandManager.id, role: "EMPLOYEE" }, report.id);
      expect(found?.id).toBe(report.id);
    });

    it("denies the would-be grand-manager before any first approval is recorded", async () => {
      const grandManager = await mkUser("gm-report-before");
      const manager = await mkUser("mgr-report-before", { managerId: grandManager.id });
      const owner = await mkUser("owner-report-before", { managerId: manager.id });
      const report = await db.expenseReport.create({
        data: { name: "R-not-yet-first-approved", ownerId: owner.id, status: ReportStatus.SUBMITTED },
      });

      expect(await getReportForUser({ id: grandManager.id, role: "EMPLOYEE" }, report.id)).toBeNull();
    });

    it("denies an unrelated employee, even on a genuinely pending-second report", async () => {
      const grandManager = await mkUser("gm-report-unrelated");
      const manager = await mkUser("mgr-report-unrelated", { managerId: grandManager.id });
      const owner = await mkUser("owner-report-unrelated", { managerId: manager.id });
      const stranger = await mkUser("stranger-report-unrelated");
      const report = await db.expenseReport.create({
        data: { name: "R-unrelated", ownerId: owner.id, status: ReportStatus.SUBMITTED, firstApprovedById: manager.id, firstApprovedAt: new Date() },
      });

      expect(await getReportForUser({ id: stranger.id, role: "EMPLOYEE" }, report.id)).toBeNull();
    });

    // Unlike canAccessReceiptAsApprover's new branch (deliberately scoped to the
    // still-SUBMITTED pending-second window only, per fix-round review), getReportForUser's
    // isSecondApprover check has no status gate — same as the pre-existing direct-approver
    // branch just above it, which also isn't status-gated. A grand-manager who decided a
    // report keeps being able to view it afterward, exactly like the direct manager always
    // could. Documenting this intentional asymmetry rather than silently "fixing" it, since
    // the review only asked to scope the receipt-image grant.
    it("the grand-manager's report-view access persists after the report has been decided (unlike the receipt-image grant)", async () => {
      const grandManager = await mkUser("gm-report-after");
      const manager = await mkUser("mgr-report-after", { managerId: grandManager.id });
      const owner = await mkUser("owner-report-after", { managerId: manager.id });
      const report = await db.expenseReport.create({
        data: {
          name: "R-decided",
          ownerId: owner.id,
          status: ReportStatus.APPROVED,
          firstApprovedById: manager.id,
          firstApprovedAt: new Date(),
          decidedAt: new Date(),
        },
      });

      const found = await getReportForUser({ id: grandManager.id, role: "EMPLOYEE" }, report.id);
      expect(found?.id).toBe(report.id);
    });
  });

  // Plan 22 (personal trips), Task 4 fix round: getReportForUser's receipts include gained
  // a `trip` relation (name/startDate/createdAt/owner.email) so the report UI can group
  // receipts by trip label without a second query. This asserts that include shape
  // directly, since nothing else in this file exercised a receipt with a tripId set.
  describe("Plan 22: trip data on receipts", () => {
    it("includes the receipt's trip (with owner email) the report UI's grouping depends on", async () => {
      const owner = await mkUser("owner-trip21");
      const trip = await db.trip.create({ data: { name: "Seattle Sales Trip", ownerId: owner.id } });
      const report = await createReport(owner.id, { name: "R-trip21" });
      await mkReceipt(owner.id, { reportId: report.id, tripId: trip.id });

      const found = await getReportForUser({ id: owner.id, role: "EMPLOYEE" }, report.id);
      const receiptTrip = found?.receipts[0].trip;
      expect(receiptTrip).not.toBeNull();
      expect(receiptTrip?.name).toBe(trip.name);
      expect(receiptTrip?.startDate).toEqual(trip.startDate);
      expect(receiptTrip?.createdAt).toEqual(trip.createdAt);
      expect(receiptTrip?.owner.email).toBe(owner.email);
    });
  });
});
