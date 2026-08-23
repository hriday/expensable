import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, ScanStatus, Role } from "@prisma/client";
import { Worker } from "bullmq";
import { createReport, submitReport, reopenReport } from "@/lib/reports";
import { canDecide, decideReport, listPendingApprovals } from "@/lib/approvals";
import { connectionOptions, QUEUE_EMAIL, closeQueues } from "@/lib/queue";
import { defaultEntityId } from "@/lib/dimensions";

const db = new PrismaClient();
afterAll(async () => {
  await closeQueues();
  await db.$disconnect();
});

async function mkUser(tag: string, overrides: Record<string, unknown> = {}) {
  return db.user.create({
    data: {
      entraOid: `sb-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@sb.test`,
      displayName: tag,
      ...overrides,
    },
  });
}

// submitReport now requires every receipt to have a category (Plan 11 Task 2) —
// mkReceipt defaults to a shared category so the many submittedReport()/submitReport()
// call sites in this file (which are exercising approval flow, not the category rule
// itself) keep passing.
let defaultCategoryId: string | null = null;
async function ensureDefaultCategory(): Promise<string> {
  if (!defaultCategoryId) {
    const category = await db.category.create({
      data: { name: `dc-default-category-${Date.now()}-${Math.random()}`, description: "test category" },
    });
    defaultCategoryId = category.id;
  }
  return defaultCategoryId;
}

async function mkReceipt(ownerId: string, overrides: Record<string, unknown> = {}) {
  const categoryId = await ensureDefaultCategory();
  return db.receipt.create({
    data: { ownerId, imagePath: "/nonexistent.jpg", source: ReceiptSource.WEB, categoryId, entityId: await defaultEntityId(), ...overrides },
  });
}

/**
 * Some scenarios below need a FINANCE-role user who also owns a report (to
 * exercise "self-approval is blocked, even for finance"). That user's owned
 * report/receipts would otherwise trip the FK constraint the next time a
 * blanket `deleteMany({ role: FINANCE })` runs — in this file or in another
 * db test file sharing the same database within the same test run. Demote
 * and unlink it once the test is done asserting so the DB stays clean for
 * everyone else.
 */
async function demoteFinanceOwner(ownerId: string) {
  await db.receipt.deleteMany({ where: { ownerId } });
  await db.expenseReport.deleteMany({ where: { ownerId } });
  await db.user.update({ where: { id: ownerId }, data: { role: Role.EMPLOYEE } });
}

async function submittedReport(ownerTag: string, mgrTag = `${ownerTag}-mgr`, total = "10.00") {
  const manager = await mkUser(mgrTag);
  const owner = await mkUser(ownerTag, { managerId: manager.id });
  const report = await createReport(owner.id, { name: `Report-${ownerTag}` });
  await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "client dinner", total });
  const submitted = await submitReport(owner.id, report.id);
  return { manager, owner, report: submitted };
}

describe("canDecide", () => {
  beforeAll(async () => {
    await db.user.deleteMany({ where: { role: Role.FINANCE } });
  });

  it("true for the owner's manager on a SUBMITTED report", async () => {
    const { manager, report } = await submittedReport("cdManager");
    expect(await canDecide(manager, report)).toBe(true);
  });

  it("false for an unrelated employee", async () => {
    const { report } = await submittedReport("cdUnrelated");
    const other = await mkUser("cdOther");
    expect(await canDecide(other, report)).toBe(false);
  });

  it("true for FINANCE only when the owner has no manager", async () => {
    await db.user.deleteMany({ where: { role: Role.FINANCE } });
    const finance = await mkUser("cdFinance", { role: Role.FINANCE });
    const owner = await mkUser("cdFinanceOwner");
    const report = await createReport(owner.id, { name: "NoMgr" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x" });
    const submitted = await submitReport(owner.id, report.id);

    expect(await canDecide(finance, submitted)).toBe(true);

    const managedOwnerScenario = await submittedReport("cdFinanceIrrelevant");
    expect(await canDecide(finance, managedOwnerScenario.report)).toBe(false);
  });

  it("false for self-approval, even for finance", async () => {
    await db.user.deleteMany({ where: { role: Role.FINANCE } });
    const owner = await mkUser("cdSelf", { role: Role.FINANCE });
    // A manager-less FINANCE owner resolves as their own approver via the FINANCE
    // fallback, so a second FINANCE user must exist for `owner` to have anyone else
    // to submit to (submitReport now rejects a submitter who is their own sole
    // resolvable approver).
    const otherFinance = await mkUser("cdSelfOtherFinance", { role: Role.FINANCE });
    const report = await createReport(owner.id, { name: "SelfFinance" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x" });
    const submitted = await submitReport(owner.id, report.id);

    expect(await canDecide(owner, submitted)).toBe(false);
    expect(await canDecide(otherFinance, submitted)).toBe(true);

    await demoteFinanceOwner(owner.id);
  });

  // L1 (Plan 23 batch 5): an AUDITOR must never decide a report, even when they resolve as
  // the owner's manager (canAccess("AUDITOR","approvals") being false doesn't itself stop
  // decideReport, which calls canDecide directly and isn't reachable only through the
  // /approvals UI/route).
  it("false for an AUDITOR set as the owner's manager, even though they'd otherwise resolve as approver", async () => {
    const auditorManager = await mkUser("cdAuditorMgr", { role: Role.AUDITOR });
    const owner = await mkUser("cdAuditorOwner", { managerId: auditorManager.id });
    const report = await createReport(owner.id, { name: "AuditorManaged" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x" });
    const submitted = await submitReport(owner.id, report.id);

    expect(await canDecide(auditorManager, submitted)).toBe(false);
  });

  it("false once the report is no longer SUBMITTED", async () => {
    const { manager, owner, report } = await submittedReport("cdDecided");
    await decideReport(manager, report.id, { decision: "APPROVED" });
    const fresh = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(await canDecide(manager, fresh)).toBe(false);
    expect(await canDecide(owner, fresh)).toBe(false);
  });
});

describe("decideReport", () => {
  // Note: unlike other describes in this file, no blanket
  // `deleteMany({ role: FINANCE })` cleanup here — the self-approval tests
  // below create FINANCE users that own a report/receipt, and deleting a
  // FINANCE user that owns data would violate the Receipt/ExpenseReport FK.
  // None of these assertions depend on an empty/exact FINANCE roster (they
  // check membership of a specific user, not the full list), so leftover
  // FINANCE users from earlier tests are harmless here.

  it("manager can approve; sets status/decidedAt and audits report.approve", async () => {
    const { manager, report } = await submittedReport("drApprove");

    const decided = await decideReport(manager, report.id, { decision: "APPROVED", comment: "lgtm" });

    expect(decided.status).toBe(ReportStatus.APPROVED);
    expect(decided.decidedAt).not.toBeNull();
    expect(decided.approverComment).toBe("lgtm");

    const audit = await db.auditLog.findFirst({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.approve" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.actorId).toBe(manager.id);
    expect(audit?.detail).toMatchObject({ decision: "APPROVED", comment: "lgtm" });
  });

  it("approve without a comment is allowed", async () => {
    const { manager, report } = await submittedReport("drApproveNoComment");

    const decided = await decideReport(manager, report.id, { decision: "APPROVED" });

    expect(decided.status).toBe(ReportStatus.APPROVED);
  });

  it("unrelated employee is blocked", async () => {
    const { report } = await submittedReport("drUnrelated");
    const other = await mkUser("drOther");

    await expect(decideReport(other, report.id, { decision: "APPROVED" })).rejects.toThrow(/not allowed/);
  });

  it("FINANCE can decide only for manager-less owners", async () => {
    const finance = await mkUser("drFinance", { role: Role.FINANCE });

    const managedOwnerScenario = await submittedReport("drFinanceManaged");
    await expect(
      decideReport(finance, managedOwnerScenario.report.id, { decision: "APPROVED" })
    ).rejects.toThrow(/not allowed/);

    const owner = await mkUser("drFinanceOwner");
    const report = await createReport(owner.id, { name: "NoMgrDecide" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x" });
    const submitted = await submitReport(owner.id, report.id);

    const decided = await decideReport(finance, submitted.id, { decision: "APPROVED" });
    expect(decided.status).toBe(ReportStatus.APPROVED);
  });

  it("self-approval is blocked", async () => {
    const owner = await mkUser("drSelf", { role: Role.FINANCE });
    const report = await createReport(owner.id, { name: "SelfFinanceDecide" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x" });
    const submitted = await submitReport(owner.id, report.id);

    await expect(decideReport(owner, submitted.id, { decision: "APPROVED" })).rejects.toThrow(/not allowed/);

    await demoteFinanceOwner(owner.id);
  });

  it("reject without a comment is blocked", async () => {
    const { manager, report } = await submittedReport("drRejectNoComment");

    await expect(decideReport(manager, report.id, { decision: "REJECTED" })).rejects.toThrow(/comment/);
    await expect(decideReport(manager, report.id, { decision: "REJECTED", comment: "   " })).rejects.toThrow(
      /comment/
    );
  });

  it("reject sets status/comment, audits report.reject, and the owner can reopen to DRAFT", async () => {
    const { manager, owner, report } = await submittedReport("drReject");

    const decided = await decideReport(manager, report.id, { decision: "REJECTED", comment: "missing receipt" });

    expect(decided.status).toBe(ReportStatus.REJECTED);
    expect(decided.approverComment).toBe("missing receipt");
    const audit = await db.auditLog.findFirst({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.reject" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.detail).toMatchObject({ decision: "REJECTED", comment: "missing receipt" });

    const reopened = await reopenReport(owner.id, report.id);
    expect(reopened.status).toBe(ReportStatus.DRAFT);
  });

  it("a second decision on an already-decided report is blocked", async () => {
    const { manager, report } = await submittedReport("drSecond");

    await decideReport(manager, report.id, { decision: "APPROVED" });

    await expect(decideReport(manager, report.id, { decision: "APPROVED" })).rejects.toThrow(/not allowed/);
    await expect(
      decideReport(manager, report.id, { decision: "REJECTED", comment: "too late" })
    ).rejects.toThrow(/not allowed/);
  });

  it("under concurrent decisions, exactly one succeeds and the report ends decided once", async () => {
    const { manager, report } = await submittedReport("drConcurrent");

    const results = await Promise.allSettled([
      decideReport(manager, report.id, { decision: "APPROVED" }),
      decideReport(manager, report.id, { decision: "REJECTED", comment: "no" }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason.message).toMatch(/not allowed/);

    const audits = await db.auditLog.findMany({
      where: {
        targetType: "ExpenseReport",
        targetId: report.id,
        action: { in: ["report.approve", "report.reject"] },
      },
    });
    expect(audits).toHaveLength(1);
  });

  it("enqueues a report-decided email job", async () => {
    const { manager, report } = await submittedReport("drQueue");

    const received: { kind: string; reportId: string }[] = [];
    const worker = new Worker(
      QUEUE_EMAIL,
      async (job) => {
        received.push(job.data);
      },
      { connection: connectionOptions() }
    );
    await worker.waitUntilReady();

    await decideReport(manager, report.id, { decision: "APPROVED" });
    await new Promise((r) => setTimeout(r, 1500));

    expect(received).toContainEqual({ kind: "report-decided", reportId: report.id });
    await worker.close();
  }, 15000);
});

describe("listPendingApprovals", () => {
  // No blanket FINANCE cleanup here either — see the note atop
  // describe("decideReport"). These assertions filter by specific
  // manager/owner ids or use toContain/not.toContain, so leftover FINANCE
  // users (some owning data from earlier self-approval tests) are harmless.

  it("lists SUBMITTED reports where the user is the owner's manager, oldest first, with owner + totals", async () => {
    const manager = await mkUser("lpaManager");
    const ownerA = await mkUser("lpaOwnerA", { managerId: manager.id });
    const ownerB = await mkUser("lpaOwnerB", { managerId: manager.id });

    const reportA = await createReport(ownerA.id, { name: "First" });
    await mkReceipt(ownerA.id, { reportId: reportA.id, scanStatus: ScanStatus.SCANNED, reason: "x", total: "5.00" });
    await submitReport(ownerA.id, reportA.id);

    await new Promise((r) => setTimeout(r, 20));

    const reportB = await createReport(ownerB.id, { name: "Second" });
    await mkReceipt(ownerB.id, {
      reportId: reportB.id,
      scanStatus: ScanStatus.SCANNED,
      reason: "x",
      total: "7.00",
      homeAmount: "8.50",
    });
    await submitReport(ownerB.id, reportB.id);

    const pending = await listPendingApprovals(manager);
    const ids = pending.map((r) => r.id);

    expect(ids.indexOf(reportA.id)).toBeLessThan(ids.indexOf(reportB.id));

    const first = pending.find((r) => r.id === reportA.id)!;
    expect(first.owner.displayName).toBe(ownerA.displayName);
    expect(first.owner.email).toBe(ownerA.email);
    expect(first.receiptCount).toBe(1);
    expect(first.total).toBe(5);

    const second = pending.find((r) => r.id === reportB.id)!;
    expect(second.total).toBe(8.5);
  });

  it("excludes the user's own reports even if somehow self-referential", async () => {
    const owner = await mkUser("lpaSelf", { role: Role.FINANCE });
    const report = await createReport(owner.id, { name: "SelfPending" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x" });
    await submitReport(owner.id, report.id);

    const pending = await listPendingApprovals(owner);
    expect(pending.map((r) => r.id)).not.toContain(report.id);

    await demoteFinanceOwner(owner.id);
  });

  it("FINANCE fallback: lists manager-less owners' SUBMITTED reports only", async () => {
    const finance = await mkUser("lpaFinance", { role: Role.FINANCE });

    const managed = await submittedReport("lpaFinanceManaged");

    const noMgrOwner = await mkUser("lpaFinanceNoMgr");
    const noMgrReport = await createReport(noMgrOwner.id, { name: "NoMgrPending" });
    await mkReceipt(noMgrOwner.id, { reportId: noMgrReport.id, scanStatus: ScanStatus.SCANNED, reason: "x" });
    const submittedNoMgr = await submitReport(noMgrOwner.id, noMgrReport.id);

    const pending = await listPendingApprovals(finance);
    const ids = pending.map((r) => r.id);

    expect(ids).toContain(submittedNoMgr.id);
    expect(ids).not.toContain(managed.report.id);
  });

  it("excludes non-SUBMITTED reports", async () => {
    const { manager, owner, report } = await submittedReport("lpaNonSubmitted");
    await decideReport(manager, report.id, { decision: "APPROVED" });

    const pending = await listPendingApprovals(manager);
    expect(pending.map((r) => r.id)).not.toContain(report.id);
    void owner;
  });
});
