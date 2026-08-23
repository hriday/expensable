import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, ScanStatus, Role } from "@prisma/client";
import { Worker } from "bullmq";
import { createReport, submitReport, reopenReport } from "@/lib/reports";
import { canDecide, decideReport, listPendingApprovals, resolveSecondApprovers } from "@/lib/approvals";
import { setSetting } from "@/lib/settings";
import { connectionOptions, QUEUE_EMAIL, closeQueues } from "@/lib/queue";
import { defaultEntityId } from "@/lib/dimensions";
import { db as libDb } from "@/lib/db";

const db = new PrismaClient();
afterAll(async () => {
  await closeQueues();
  await db.$disconnect();
});

async function mkUser(tag: string, overrides: Record<string, unknown> = {}) {
  return db.user.create({
    data: {
      entraOid: `da-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@da.test`,
      displayName: tag,
      ...overrides,
    },
  });
}

let defaultCategoryId: string | null = null;
async function ensureDefaultCategory(): Promise<string> {
  if (!defaultCategoryId) {
    const category = await db.category.create({
      data: { name: `da-default-category-${Date.now()}-${Math.random()}`, description: "test category" },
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

async function clearRule(admin: { id: string }, key: "autoApproveThresholdCad" | "dualApproveThresholdCad") {
  await setSetting(admin.id, key, "");
}

/** Listens on the email queue for `waitMs`, then returns everything received. */
async function collectEmails(action: () => Promise<void>, waitMs = 1500): Promise<{ kind: string; reportId: string }[]> {
  const received: { kind: string; reportId: string }[] = [];
  const worker = new Worker(
    QUEUE_EMAIL,
    async (job) => {
      received.push(job.data);
    },
    { connection: connectionOptions() }
  );
  await worker.waitUntilReady();
  await action();
  await new Promise((r) => setTimeout(r, waitMs));
  await worker.close();
  return received;
}

/**
 * Builds a SUBMITTED report for `ownerTag` with the given CAD `total`, owned by a chain of
 * manager -> grandManager (both created fresh) unless `noGrandManager` is set, in which case
 * the manager has no manager of their own (dual stage-2 falls back to FINANCE for that
 * report).
 */
async function submittedReportWithChain(opts: {
  ownerTag: string;
  total: string;
  noGrandManager?: boolean;
}) {
  const grandManager = opts.noGrandManager ? null : await mkUser(`${opts.ownerTag}-gm`);
  const manager = await mkUser(`${opts.ownerTag}-mgr`, grandManager ? { managerId: grandManager.id } : {});
  const owner = await mkUser(opts.ownerTag, { managerId: manager.id });
  const report = await createReport(owner.id, { name: `Report-${opts.ownerTag}` });
  await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "client dinner", total: opts.total });
  const submitted = await submitReport(owner.id, report.id);
  return { grandManager, manager, owner, report: submitted };
}

/**
 * Some scenarios below need a FINANCE-role user who also owns a report/receipt (to exercise
 * self-approval exclusion for a manager-less-owner report). That user's owned data would
 * otherwise trip the FK constraint the next time a blanket `deleteMany({ role: FINANCE })`
 * runs elsewhere in this shared test database — same precedent as decide.test.ts.
 */
async function demoteFinanceOwner(ownerId: string) {
  await db.receipt.deleteMany({ where: { ownerId } });
  await db.expenseReport.deleteMany({ where: { ownerId } });
  await db.user.update({ where: { id: ownerId }, data: { role: Role.EMPLOYEE } });
}

describe("dual approval", () => {
  describe("setSetting cross-key guard (h)", () => {
    it("rejects dualApproveThresholdCad <= autoApproveThresholdCad with /threshold/, naming both keys", async () => {
      const admin = await mkUser("h-admin", { role: Role.ADMIN });
      await setSetting(admin.id, "autoApproveThresholdCad", "100.00");

      await expect(setSetting(admin.id, "dualApproveThresholdCad", "100.00")).rejects.toThrow(/threshold/);
      await expect(setSetting(admin.id, "dualApproveThresholdCad", "100.00")).rejects.toThrow(/dualApproveThresholdCad/);
      await expect(setSetting(admin.id, "dualApproveThresholdCad", "100.00")).rejects.toThrow(/autoApproveThresholdCad/);
      await expect(setSetting(admin.id, "dualApproveThresholdCad", "50.00")).rejects.toThrow(/threshold/);

      await clearRule(admin, "autoApproveThresholdCad");
    });

    it("rejects autoApproveThresholdCad >= an already-set dualApproveThresholdCad with /threshold/", async () => {
      const admin = await mkUser("h-admin2", { role: Role.ADMIN });
      await setSetting(admin.id, "dualApproveThresholdCad", "500.00");

      await expect(setSetting(admin.id, "autoApproveThresholdCad", "500.00")).rejects.toThrow(/threshold/);
      await expect(setSetting(admin.id, "autoApproveThresholdCad", "600.00")).rejects.toThrow(/threshold/);

      await clearRule(admin, "dualApproveThresholdCad");
    });

    it("accepts dual strictly greater than auto, in either write order", async () => {
      const admin = await mkUser("h-admin3", { role: Role.ADMIN });
      await setSetting(admin.id, "autoApproveThresholdCad", "50.00");
      const dual = await setSetting(admin.id, "dualApproveThresholdCad", "500.00");
      expect(dual.value).toBe("500.00");
      await clearRule(admin, "autoApproveThresholdCad");
      await clearRule(admin, "dualApproveThresholdCad");

      const dualFirst = await setSetting(admin.id, "dualApproveThresholdCad", "500.00");
      expect(dualFirst.value).toBe("500.00");
      const autoSecond = await setSetting(admin.id, "autoApproveThresholdCad", "50.00");
      expect(autoSecond.value).toBe("50.00");
      await clearRule(admin, "autoApproveThresholdCad");
      await clearRule(admin, "dualApproveThresholdCad");
    });

    it("rejects an invalid dualApproveThresholdCad value shape", async () => {
      const admin = await mkUser("h-admin4", { role: Role.ADMIN });
      await expect(setSetting(admin.id, "dualApproveThresholdCad", "not-a-number")).rejects.toThrow(/invalid/);
      await expect(setSetting(admin.id, "dualApproveThresholdCad", "-5")).rejects.toThrow(/invalid/);
      await expect(setSetting(admin.id, "dualApproveThresholdCad", "0")).rejects.toThrow(/invalid/);
    });
  });

  describe("threshold trigger + two-stage flow", () => {
    it("(a) report > threshold: manager first-approves (stays SUBMITTED, audited, emails the grand-manager not decided-email); grand-manager approves (APPROVED, audited, owner emailed decided)", async () => {
      const admin = await mkUser("a-admin", { role: Role.ADMIN });
      await setSetting(admin.id, "dualApproveThresholdCad", "500.00");

      const { grandManager, manager, owner, report } = await submittedReportWithChain({ ownerTag: "a-owner", total: "600.00" });

      const firstEmails = await collectEmails(async () => {
        const afterFirst = await decideReport(manager, report.id, { decision: "APPROVED", comment: "lgtm" });
        expect(afterFirst.status).toBe(ReportStatus.SUBMITTED);
        expect(afterFirst.firstApprovedById).toBe(manager.id);
        expect(afterFirst.firstApprovedAt).not.toBeNull();
      });
      expect(firstEmails).toContainEqual({ kind: "report-first-approved", reportId: report.id });
      expect(firstEmails.some((e) => e.kind === "report-decided")).toBe(false);

      const firstApproveAudit = await db.auditLog.findFirst({
        where: { targetType: "ExpenseReport", targetId: report.id, action: "report.first_approve" },
      });
      expect(firstApproveAudit).not.toBeNull();
      expect(firstApproveAudit?.actorId).toBe(manager.id);
      expect(firstApproveAudit?.detail).toEqual({ comment: "lgtm" });
      // Not yet finalized — no report.approve audit row.
      const noApproveYet = await db.auditLog.findFirst({
        where: { targetType: "ExpenseReport", targetId: report.id, action: "report.approve" },
      });
      expect(noApproveYet).toBeNull();

      const stillSubmitted = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
      expect(await canDecide(manager, stillSubmitted)).toBe(false); // already first-approved, can't decide again
      expect(await canDecide(grandManager!, stillSubmitted)).toBe(true);

      const secondEmails = await collectEmails(async () => {
        const finalDecided = await decideReport(grandManager!, report.id, { decision: "APPROVED", comment: "confirmed" });
        expect(finalDecided.status).toBe(ReportStatus.APPROVED);
        expect(finalDecided.decidedAt).not.toBeNull();
        expect(finalDecided.approverComment).toBe("confirmed");
      });
      expect(secondEmails).toContainEqual({ kind: "report-decided", reportId: report.id });

      const approveAudit = await db.auditLog.findFirst({
        where: { targetType: "ExpenseReport", targetId: report.id, action: "report.approve" },
      });
      expect(approveAudit).not.toBeNull();
      expect(approveAudit?.actorId).toBe(grandManager!.id);
      expect(approveAudit?.detail).toMatchObject({ decision: "APPROVED", comment: "confirmed" });

      void owner;
      await clearRule(admin, "dualApproveThresholdCad");
    });

    it("(b) the same person cannot give both approvals: manager's own second attempt is /not allowed/", async () => {
      const admin = await mkUser("b-admin", { role: Role.ADMIN });
      await setSetting(admin.id, "dualApproveThresholdCad", "500.00");

      const { manager, report } = await submittedReportWithChain({ ownerTag: "b-owner", total: "600.00" });

      await decideReport(manager, report.id, { decision: "APPROVED" });
      await expect(decideReport(manager, report.id, { decision: "APPROVED" })).rejects.toThrow(/not allowed/);

      const stillSubmitted = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
      expect(stillSubmitted.status).toBe(ReportStatus.SUBMITTED);

      await clearRule(admin, "dualApproveThresholdCad");
    });

    it("(c) the report's owner can never decide either stage", async () => {
      const admin = await mkUser("c-admin", { role: Role.ADMIN });
      await setSetting(admin.id, "dualApproveThresholdCad", "500.00");

      const { manager, grandManager, owner, report } = await submittedReportWithChain({ ownerTag: "c-owner", total: "600.00" });

      await expect(decideReport(owner, report.id, { decision: "APPROVED" })).rejects.toThrow(/not allowed/);

      await decideReport(manager, report.id, { decision: "APPROVED" });
      const pending = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
      expect(await canDecide(owner, pending)).toBe(false);
      await expect(decideReport(owner, report.id, { decision: "APPROVED" })).rejects.toThrow(/not allowed/);

      void grandManager;
      await clearRule(admin, "dualApproveThresholdCad");
    });

    it("(d) report <= threshold: single approval, exactly as today (no first-approve stage)", async () => {
      const admin = await mkUser("d-admin", { role: Role.ADMIN });
      await setSetting(admin.id, "dualApproveThresholdCad", "500.00");

      const { manager, report } = await submittedReportWithChain({ ownerTag: "d-owner", total: "400.00" });

      const decided = await decideReport(manager, report.id, { decision: "APPROVED" });
      expect(decided.status).toBe(ReportStatus.APPROVED);
      expect(decided.firstApprovedById).toBeNull();
      expect(decided.decidedAt).not.toBeNull();

      const approveAudit = await db.auditLog.findFirst({
        where: { targetType: "ExpenseReport", targetId: report.id, action: "report.approve" },
      });
      expect(approveAudit).not.toBeNull();
      const firstApproveAudit = await db.auditLog.findFirst({
        where: { targetType: "ExpenseReport", targetId: report.id, action: "report.first_approve" },
      });
      expect(firstApproveAudit).toBeNull();

      await clearRule(admin, "dualApproveThresholdCad");
    });

    it("an exact-boundary report (total === threshold) is single-stage — dual requires STRICTLY greater", async () => {
      const admin = await mkUser("d2-admin", { role: Role.ADMIN });
      await setSetting(admin.id, "dualApproveThresholdCad", "500.00");

      const { manager, report } = await submittedReportWithChain({ ownerTag: "d2-owner", total: "500.00" });

      const decided = await decideReport(manager, report.id, { decision: "APPROVED" });
      expect(decided.status).toBe(ReportStatus.APPROVED);
      expect(decided.firstApprovedById).toBeNull();

      await clearRule(admin, "dualApproveThresholdCad");
    });

    it("(e) threshold unset: single approval regardless of amount (off by default)", async () => {
      const { manager, report } = await submittedReportWithChain({ ownerTag: "e-owner", total: "999999.00" });

      const decided = await decideReport(manager, report.id, { decision: "APPROVED" });
      expect(decided.status).toBe(ReportStatus.APPROVED);
      expect(decided.firstApprovedById).toBeNull();
    });

    it("(f) manager-less grand-manager: a FINANCE user (not the first approver) completes stage 2", async () => {
      const admin = await mkUser("f-admin", { role: Role.ADMIN });
      await setSetting(admin.id, "dualApproveThresholdCad", "500.00");

      const { manager, owner, report } = await submittedReportWithChain({
        ownerTag: "f-owner",
        total: "600.00",
        noGrandManager: true,
      });
      const finance = await mkUser("f-finance", { role: Role.FINANCE });
      const otherFinance = await mkUser("f-other-finance", { role: Role.FINANCE });

      const afterFirst = await decideReport(manager, report.id, { decision: "APPROVED" });
      expect(afterFirst.status).toBe(ReportStatus.SUBMITTED);
      expect(afterFirst.firstApprovedById).toBe(manager.id);

      // FINANCE is unscoped in resolveSecondApprovers' fallback (every FINANCE user, same as
      // resolveApprovers), so other test files' leftover FINANCE users may legitimately be
      // in this set too — assert containment + the manager's exclusion, not exact equality.
      const secondApproverIds = (await resolveSecondApprovers(owner.id, manager.id)).map((u) => u.id);
      expect(secondApproverIds).toContain(finance.id);
      expect(secondApproverIds).toContain(otherFinance.id);
      expect(secondApproverIds).not.toContain(manager.id);

      const finalDecided = await decideReport(finance, report.id, { decision: "APPROVED" });
      expect(finalDecided.status).toBe(ReportStatus.APPROVED);

      await clearRule(admin, "dualApproveThresholdCad");
    });

    it("(g) REJECT after first approval rejects outright; reopen clears first-approval fields", async () => {
      const admin = await mkUser("g-admin", { role: Role.ADMIN });
      await setSetting(admin.id, "dualApproveThresholdCad", "500.00");

      const { grandManager, manager, owner, report } = await submittedReportWithChain({ ownerTag: "g-owner", total: "600.00" });

      await decideReport(manager, report.id, { decision: "APPROVED" });

      const rejected = await decideReport(grandManager!, report.id, { decision: "REJECTED", comment: "needs receipts" });
      expect(rejected.status).toBe(ReportStatus.REJECTED);
      expect(rejected.firstApprovedById).toBe(manager.id); // reject doesn't itself clear it — reopen does

      const rejectAudit = await db.auditLog.findFirst({
        where: { targetType: "ExpenseReport", targetId: report.id, action: "report.reject" },
      });
      expect(rejectAudit).not.toBeNull();
      expect(rejectAudit?.actorId).toBe(grandManager!.id);

      const reopened = await reopenReport(owner.id, report.id);
      expect(reopened.status).toBe(ReportStatus.DRAFT);
      expect(reopened.firstApprovedById).toBeNull();
      expect(reopened.firstApprovedAt).toBeNull();

      await clearRule(admin, "dualApproveThresholdCad");
    });

    it("(i) concurrent double first-approve: exactly one records, the loser is rejected with /already/", async () => {
      const admin = await mkUser("i-admin", { role: Role.ADMIN });
      await setSetting(admin.id, "dualApproveThresholdCad", "500.00");

      const { manager, report } = await submittedReportWithChain({ ownerTag: "i-owner", total: "600.00" });

      // Warm the shared @/lib/db pool first — same pattern as tests/db/reassign-entity.test.ts
      // and tests/db/recategorize.test.ts, so the two "concurrent" calls below actually race
      // instead of serializing against a cold connection pool.
      await Promise.all([libDb.$queryRaw`SELECT 1`, libDb.$queryRaw`SELECT 1`]);

      const results = await Promise.allSettled([
        decideReport(manager, report.id, { decision: "APPROVED" }),
        decideReport(manager, report.id, { decision: "APPROVED" }),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason.message).toMatch(/already/);

      const finalState = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
      expect(finalState.status).toBe(ReportStatus.SUBMITTED);
      expect(finalState.firstApprovedById).toBe(manager.id);

      const firstApproveAudits = await db.auditLog.findMany({
        where: { targetType: "ExpenseReport", targetId: report.id, action: "report.first_approve" },
      });
      expect(firstApproveAudits).toHaveLength(1);

      await clearRule(admin, "dualApproveThresholdCad");
    });

    it("(j) listPendingApprovals for the grand-manager contains only pending-second rows, flagged pendingSecond: true", async () => {
      const admin = await mkUser("j-admin", { role: Role.ADMIN });
      await setSetting(admin.id, "dualApproveThresholdCad", "500.00");

      const { grandManager: gmA, manager: managerA, report: reportA } = await submittedReportWithChain({
        ownerTag: "j-ownerA",
        total: "600.00",
      });
      // A second report under the SAME grand-manager, not yet first-approved — must NOT
      // appear in the grand-manager's list.
      const managerB = await mkUser("j-mgrB", { managerId: gmA!.id });
      const ownerB = await mkUser("j-ownerB", { managerId: managerB.id });
      const reportB = await createReport(ownerB.id, { name: "Report-j-ownerB" });
      await mkReceipt(ownerB.id, { reportId: reportB.id, scanStatus: ScanStatus.SCANNED, reason: "x", total: "700.00" });
      await submitReport(ownerB.id, reportB.id);

      await decideReport(managerA, reportA.id, { decision: "APPROVED" });

      const pending = await listPendingApprovals(gmA!);
      const ids = pending.map((r) => r.id);
      expect(ids).toContain(reportA.id);
      expect(ids).not.toContain(reportB.id);

      const rowA = pending.find((r) => r.id === reportA.id)!;
      expect(rowA.pendingSecond).toBe(true);

      await clearRule(admin, "dualApproveThresholdCad");
    });
  });

  describe("canDecide stage-2 semantics", () => {
    it("a FINANCE user who owns a manager-less report can still be excluded from double-approving their own report at either stage", async () => {
      const admin = await mkUser("k-admin", { role: Role.ADMIN });
      await setSetting(admin.id, "dualApproveThresholdCad", "500.00");

      // Manager-less owner: resolveApprovers/resolveSecondApprovers both fall back to
      // FINANCE. Owner is themself FINANCE, but self-approval is excluded regardless.
      await db.user.deleteMany({ where: { role: Role.FINANCE } });
      const owner = await mkUser("k-owner", { role: Role.FINANCE });
      const otherFinanceA = await mkUser("k-financeA", { role: Role.FINANCE });
      const otherFinanceB = await mkUser("k-financeB", { role: Role.FINANCE });
      const report = await createReport(owner.id, { name: "K Report" });
      await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x", total: "600.00" });
      const submitted = await submitReport(owner.id, report.id);

      expect(await canDecide(owner, submitted)).toBe(false);

      const afterFirst = await decideReport(otherFinanceA, report.id, { decision: "APPROVED" });
      expect(afterFirst.status).toBe(ReportStatus.SUBMITTED);
      expect(afterFirst.firstApprovedById).toBe(otherFinanceA.id);

      expect(await canDecide(owner, afterFirst)).toBe(false);
      expect(await canDecide(otherFinanceA, afterFirst)).toBe(false); // already first-approved
      expect(await canDecide(otherFinanceB, afterFirst)).toBe(true);

      const finalDecided = await decideReport(otherFinanceB, report.id, { decision: "APPROVED" });
      expect(finalDecided.status).toBe(ReportStatus.APPROVED);

      await demoteFinanceOwner(owner.id);
      await clearRule(admin, "dualApproveThresholdCad");
    });
  });
});
