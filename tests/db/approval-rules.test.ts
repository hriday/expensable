import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, ScanStatus, Role } from "@prisma/client";
import { Worker } from "bullmq";
import { createReport, submitReport } from "@/lib/reports";
import { canDecide, listPendingApprovals } from "@/lib/approvals";
import { setSetting } from "@/lib/settings";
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
      entraOid: `ar-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@ar.test`,
      displayName: tag,
      ...overrides,
    },
  });
}

let defaultCategoryId: string | null = null;
async function ensureDefaultCategory(): Promise<string> {
  if (!defaultCategoryId) {
    const category = await db.category.create({
      data: { name: `ar-default-category-${Date.now()}-${Math.random()}`, description: "test category" },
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

async function clearRule(admin: { id: string }, key: "autoApproveThresholdCad" | "escalationDays") {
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

describe("approval rules", () => {
  let admin: { id: string };

  beforeAll(async () => {
    admin = await mkUser("arAdmin", { role: Role.ADMIN });
  });

  describe("setSetting validation for the two rule keys", () => {
    it("rejects an invalid autoApproveThresholdCad value", async () => {
      await expect(setSetting(admin.id, "autoApproveThresholdCad", "not-a-number")).rejects.toThrow(/invalid/);
      await expect(setSetting(admin.id, "autoApproveThresholdCad", "-5")).rejects.toThrow(/invalid/);
      await expect(setSetting(admin.id, "autoApproveThresholdCad", "0")).rejects.toThrow(/invalid/);
      await expect(setSetting(admin.id, "autoApproveThresholdCad", "5.123")).rejects.toThrow(/invalid/);
      await clearRule(admin, "autoApproveThresholdCad");
    });

    it("rejects an invalid escalationDays value", async () => {
      await expect(setSetting(admin.id, "escalationDays", "not-a-number")).rejects.toThrow(/invalid/);
      await expect(setSetting(admin.id, "escalationDays", "-1")).rejects.toThrow(/invalid/);
      await expect(setSetting(admin.id, "escalationDays", "0")).rejects.toThrow(/invalid/);
      await expect(setSetting(admin.id, "escalationDays", "2.5")).rejects.toThrow(/invalid/);
      await clearRule(admin, "escalationDays");
    });

    it("accepts valid values and clearing to empty turns the rule back off", async () => {
      const setting = await setSetting(admin.id, "autoApproveThresholdCad", "50.00");
      expect(setting.value).toBe("50.00");
      await clearRule(admin, "autoApproveThresholdCad");

      const days = await setSetting(admin.id, "escalationDays", "5");
      expect(days.value).toBe("5");
      await clearRule(admin, "escalationDays");
    });
  });

  describe("submitReport auto-approve threshold", () => {
    it("(a) report total <= threshold auto-approves at submit, audits, and notifies the submitter (not the approver)", async () => {
      await setSetting(admin.id, "autoApproveThresholdCad", "50.00");
      const manager = await mkUser("aaMgrLow");
      const owner = await mkUser("aaOwnerLow", { managerId: manager.id });
      const report = await createReport(owner.id, { name: "SmallOne" });
      await mkReceipt(owner.id, {
        reportId: report.id,
        scanStatus: ScanStatus.SCANNED,
        reason: "coffee",
        total: "12.34",
      });

      const emails = await collectEmails(async () => {
        const submitted = await submitReport(owner.id, report.id);
        expect(submitted.status).toBe(ReportStatus.APPROVED);
        expect(submitted.decidedAt).not.toBeNull();
        expect(submitted.approverComment).toMatch(/Auto-approved by policy/);
        expect(submitted.approverComment).toContain("50.00");
      });

      expect(emails).not.toContainEqual({ kind: "report-submitted", reportId: report.id });
      expect(emails).toContainEqual({ kind: "report-decided", reportId: report.id });

      const audit = await db.auditLog.findFirst({
        where: { targetType: "ExpenseReport", targetId: report.id, action: "report.auto_approved" },
      });
      expect(audit).not.toBeNull();
      expect(audit?.actorId).toBeNull();
      expect(audit?.detail).toMatchObject({ thresholdCad: 50, totalCad: 12.34 });

      await clearRule(admin, "autoApproveThresholdCad");
    }, 15000);

    it("auto-approves an exact-boundary report whose rounded total equals the threshold, surviving float drift in the sum", async () => {
      // 0.07 + 0.08 === 0.15000000000000002 in plain JS float addition (a classic binary
      // float artifact), which is > 0.15 — so comparing the *unrounded* sum against an
      // inclusive threshold of "0.15" would wrongly reject this as over threshold even
      // though it rounds to exactly 0.15. This receipt pair specifically reproduces that
      // drift (verified failing against the pre-round2 comparison before this fix landed).
      expect(0.07 + 0.08).not.toBe(0.15);
      await setSetting(admin.id, "autoApproveThresholdCad", "0.15");
      const manager = await mkUser("aaMgrBoundary");
      const owner = await mkUser("aaOwnerBoundary", { managerId: manager.id });
      const report = await createReport(owner.id, { name: "BoundaryOne" });
      await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x", total: "0.07" });
      await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x", total: "0.08" });

      const submitted = await submitReport(owner.id, report.id);

      expect(submitted.status).toBe(ReportStatus.APPROVED);

      const audit = await db.auditLog.findFirst({
        where: { targetType: "ExpenseReport", targetId: report.id, action: "report.auto_approved" },
      });
      // Exact equality (not toBeCloseTo): a re-introduced drift bug would store
      // 0.15000000000000002 here instead of 0.15, and this assertion would catch it.
      expect(audit?.detail).toEqual({ thresholdCad: 0.15, totalCad: 0.15 });

      await clearRule(admin, "autoApproveThresholdCad");
    }, 15000);

    it("(b) report total > threshold submits normally and emails the approver, not the owner", async () => {
      await setSetting(admin.id, "autoApproveThresholdCad", "50.00");
      const manager = await mkUser("aaMgrHigh");
      const owner = await mkUser("aaOwnerHigh", { managerId: manager.id });
      const report = await createReport(owner.id, { name: "BigOne" });
      await mkReceipt(owner.id, {
        reportId: report.id,
        scanStatus: ScanStatus.SCANNED,
        reason: "hotel",
        total: "500.00",
      });

      const emails = await collectEmails(async () => {
        const submitted = await submitReport(owner.id, report.id);
        expect(submitted.status).toBe(ReportStatus.SUBMITTED);
        expect(submitted.decidedAt).toBeNull();
      });

      expect(emails).toContainEqual({ kind: "report-submitted", reportId: report.id });
      expect(emails).not.toContainEqual({ kind: "report-decided", reportId: report.id });

      const audit = await db.auditLog.findFirst({
        where: { targetType: "ExpenseReport", targetId: report.id, action: "report.auto_approved" },
      });
      expect(audit).toBeNull();

      await clearRule(admin, "autoApproveThresholdCad");
    }, 15000);

    it("(c) threshold unset submits normally regardless of amount", async () => {
      const manager = await mkUser("aaMgrUnset");
      const owner = await mkUser("aaOwnerUnset", { managerId: manager.id });
      const report = await createReport(owner.id, { name: "NoRuleOne" });
      await mkReceipt(owner.id, {
        reportId: report.id,
        scanStatus: ScanStatus.SCANNED,
        reason: "coffee",
        total: "1.00",
      });

      const submitted = await submitReport(owner.id, report.id);
      expect(submitted.status).toBe(ReportStatus.SUBMITTED);

      const audit = await db.auditLog.findFirst({
        where: { targetType: "ExpenseReport", targetId: report.id, action: "report.auto_approved" },
      });
      expect(audit).toBeNull();
    });
  });

  describe("escalation", () => {
    beforeAll(async () => {
      await db.user.deleteMany({ where: { role: Role.FINANCE } });
    });

    async function mkSubmittedReport(tag: string, daysAgo: number) {
      const manager = await mkUser(`escMgr-${tag}`);
      const owner = await mkUser(`escOwner-${tag}`, { managerId: manager.id });
      const report = await createReport(owner.id, { name: `Esc-${tag}` });
      await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x", total: "9.00" });
      const submitted = await submitReport(owner.id, report.id);
      // Backdating submittedAt is the one hand-set field in this suite — everything else
      // goes through the real submit flow. Direct db.expenseReport.update after a real
      // submit is how we simulate "this report has been sitting for N days" without
      // waiting N real days.
      const backdated = await db.expenseReport.update({
        where: { id: submitted.id },
        data: { submittedAt: new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000) },
      });
      return { manager, owner, report: backdated };
    }

    it("(e) escalationDays=2: a report submitted 3 days ago is decidable by FINANCE and listed; 1 day ago is neither", async () => {
      await setSetting(admin.id, "escalationDays", "2");
      const finance = await mkUser("escFinance1", { role: Role.FINANCE });

      const old = await mkSubmittedReport("old", 3);
      const recent = await mkSubmittedReport("recent", 1);

      expect(await canDecide(finance, old.report)).toBe(true);
      expect(await canDecide(finance, recent.report)).toBe(false);

      const pending = await listPendingApprovals(finance);
      const ids = pending.map((r) => r.id);
      expect(ids).toContain(old.report.id);
      expect(ids).not.toContain(recent.report.id);

      await clearRule(admin, "escalationDays");
    });

    it("(f) an escalated FINANCE user who owns the report still cannot decide it", async () => {
      await setSetting(admin.id, "escalationDays", "2");
      const financeOwner = await mkUser("escFinanceOwner", { role: Role.FINANCE });
      const otherFinance = await mkUser("escOtherFinance", { role: Role.FINANCE });
      const report = await createReport(financeOwner.id, { name: "SelfEscalated" });
      await mkReceipt(financeOwner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x" });
      const submitted = await submitReport(financeOwner.id, report.id);
      const backdated = await db.expenseReport.update({
        where: { id: submitted.id },
        data: { submittedAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000) },
      });

      expect(await canDecide(financeOwner, backdated)).toBe(false);
      expect(await canDecide(otherFinance, backdated)).toBe(true);

      const pending = await listPendingApprovals(financeOwner);
      expect(pending.map((r) => r.id)).not.toContain(backdated.id);

      await db.receipt.deleteMany({ where: { ownerId: financeOwner.id } });
      await db.expenseReport.deleteMany({ where: { ownerId: financeOwner.id } });
      await db.user.update({ where: { id: financeOwner.id }, data: { role: Role.EMPLOYEE } });
      await clearRule(admin, "escalationDays");
    });

    it("(g) the manager can still decide (and sees) an escalated report as before", async () => {
      await setSetting(admin.id, "escalationDays", "2");
      const { manager, report } = await mkSubmittedReport("mgrStillWorks", 3);

      expect(await canDecide(manager, report)).toBe(true);
      const pending = await listPendingApprovals(manager);
      expect(pending.map((r) => r.id)).toContain(report.id);

      await clearRule(admin, "escalationDays");
    });

    it("(h) escalationDays unset: FINANCE cannot decide or see an old report they don't otherwise approve", async () => {
      const finance = await mkUser("escFinanceNoRule", { role: Role.FINANCE });
      const { report } = await mkSubmittedReport("noRule", 30);

      expect(await canDecide(finance, report)).toBe(false);
      const pending = await listPendingApprovals(finance);
      expect(pending.map((r) => r.id)).not.toContain(report.id);
    });
  });
});
