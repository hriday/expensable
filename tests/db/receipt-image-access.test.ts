import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus } from "@prisma/client";
import { canAccessReceiptAsApprover, canAccessReceiptAsAuditor } from "@/lib/receipt-files";
import { defaultEntityId } from "@/lib/dimensions";

const db = new PrismaClient();
afterAll(async () => {
  await db.$disconnect();
});

async function mkUser(tag: string, overrides: Record<string, unknown> = {}) {
  return db.user.create({
    data: {
      entraOid: `ria-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@ria.test`,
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

describe("canAccessReceiptAsApprover", () => {
  it("allows the receipt owner's manager when the receipt is filed on a SUBMITTED report", async () => {
    const manager = await mkUser("mgr");
    const owner = await mkUser("owner", { managerId: manager.id });
    const report = await db.expenseReport.create({ data: { name: "R", ownerId: owner.id, status: ReportStatus.SUBMITTED } });
    const receipt = await mkReceipt(owner.id, { reportId: report.id });

    const allowed = await canAccessReceiptAsApprover({ id: manager.id, role: "EMPLOYEE" }, receipt);
    expect(allowed).toBe(true);
  });

  // L2 (Plan 23 batch 5): a DRAFT report (receipts filed but not yet submitted) is still the
  // owner's private in-progress work — the manager must not get receipt-image access before
  // it's submitted, mirroring getReportForUser's isDirectApprover gate.
  it("denies the manager when the receipt is filed on a still-DRAFT report", async () => {
    const manager = await mkUser("mgrDraft");
    const owner = await mkUser("ownerDraft", { managerId: manager.id });
    const report = await db.expenseReport.create({ data: { name: "R-draft", ownerId: owner.id, status: ReportStatus.DRAFT } });
    const receipt = await mkReceipt(owner.id, { reportId: report.id });

    const allowed = await canAccessReceiptAsApprover({ id: manager.id, role: "EMPLOYEE" }, receipt);
    expect(allowed).toBe(false);
  });

  it("denies an unrelated EMPLOYEE", async () => {
    const manager = await mkUser("mgr2");
    const owner = await mkUser("owner2", { managerId: manager.id });
    const stranger = await mkUser("stranger");
    const report = await db.expenseReport.create({ data: { name: "R", ownerId: owner.id, status: ReportStatus.SUBMITTED } });
    const receipt = await mkReceipt(owner.id, { reportId: report.id });

    const allowed = await canAccessReceiptAsApprover({ id: stranger.id, role: "EMPLOYEE" }, receipt);
    expect(allowed).toBe(false);
  });

  it("denies the manager when the receipt is not filed on any report", async () => {
    const manager = await mkUser("mgr3");
    const owner = await mkUser("owner3", { managerId: manager.id });
    const receipt = await mkReceipt(owner.id, { reportId: null });

    const allowed = await canAccessReceiptAsApprover({ id: manager.id, role: "EMPLOYEE" }, receipt);
    expect(allowed).toBe(false);
  });

  // Plan 14 (dual approval) fix round 1: a pending-second report's resolved SECOND approver
  // (grand-manager, or the FINANCE fallback) needs receipt-image access too — without this,
  // a grand-manager who can open the approval detail page (getReportForUser's own
  // second-approver grant) would still see zero receipt evidence on it. These tests build
  // the ExpenseReport row directly (status/firstApprovedById set by hand) rather than going
  // through the real submit/decide flow — this function only reads those two raw fields, so
  // there's nothing decideReport's own machinery would add here.
  describe("Plan 14: second-approver (dual approval) grant", () => {
    it("grants the grand-manager access to a pending-second report's receipt", async () => {
      const grandManager = await mkUser("gm-grant");
      const manager = await mkUser("mgr-grant", { managerId: grandManager.id });
      const owner = await mkUser("owner-grant", { managerId: manager.id });
      const report = await db.expenseReport.create({
        data: { name: "R-pending-second", ownerId: owner.id, status: ReportStatus.SUBMITTED, firstApprovedById: manager.id, firstApprovedAt: new Date() },
      });
      const receipt = await mkReceipt(owner.id, { reportId: report.id });

      const allowed = await canAccessReceiptAsApprover({ id: grandManager.id, role: "EMPLOYEE" }, receipt);
      expect(allowed).toBe(true);
    });

    it("denies the would-be grand-manager before any first approval is recorded", async () => {
      const grandManager = await mkUser("gm-before");
      const manager = await mkUser("mgr-before", { managerId: grandManager.id });
      const owner = await mkUser("owner-before", { managerId: manager.id });
      const report = await db.expenseReport.create({
        data: { name: "R-not-yet-first-approved", ownerId: owner.id, status: ReportStatus.SUBMITTED },
      });
      const receipt = await mkReceipt(owner.id, { reportId: report.id });

      const allowed = await canAccessReceiptAsApprover({ id: grandManager.id, role: "EMPLOYEE" }, receipt);
      expect(allowed).toBe(false);
    });

    it("denies the grand-manager once the report has already been decided (APPROVED)", async () => {
      const grandManager = await mkUser("gm-after");
      const manager = await mkUser("mgr-after", { managerId: grandManager.id });
      const owner = await mkUser("owner-after", { managerId: manager.id });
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
      const receipt = await mkReceipt(owner.id, { reportId: report.id });

      const allowed = await canAccessReceiptAsApprover({ id: grandManager.id, role: "EMPLOYEE" }, receipt);
      expect(allowed).toBe(false);
    });

    it("denies an unrelated user, even on a genuinely pending-second report", async () => {
      const grandManager = await mkUser("gm-unrelated");
      const manager = await mkUser("mgr-unrelated", { managerId: grandManager.id });
      const owner = await mkUser("owner-unrelated", { managerId: manager.id });
      const stranger = await mkUser("stranger-unrelated");
      const report = await db.expenseReport.create({
        data: { name: "R-unrelated", ownerId: owner.id, status: ReportStatus.SUBMITTED, firstApprovedById: manager.id, firstApprovedAt: new Date() },
      });
      const receipt = await mkReceipt(owner.id, { reportId: report.id });

      const allowed = await canAccessReceiptAsApprover({ id: stranger.id, role: "EMPLOYEE" }, receipt);
      expect(allowed).toBe(false);
    });

    it("manager-less grand-manager: falls back to FINANCE, excluding the first approver themself", async () => {
      const manager = await mkUser("mgr-fallback"); // no manager of their own
      const owner = await mkUser("owner-fallback", { managerId: manager.id });
      const finance = await mkUser("finance-fallback", { role: "FINANCE" });
      const report = await db.expenseReport.create({
        data: { name: "R-fallback", ownerId: owner.id, status: ReportStatus.SUBMITTED, firstApprovedById: manager.id, firstApprovedAt: new Date() },
      });
      const receipt = await mkReceipt(owner.id, { reportId: report.id });

      expect(await canAccessReceiptAsApprover({ id: finance.id, role: "FINANCE" }, receipt)).toBe(true);
    });
  });
});

// Plan 8 Task 3 fix 1: canAccessReceipt no longer grants AUDITOR a blanket read - it's
// scoped here to receipts filed on a DECIDED report (APPROVED or REJECTED), so an auditor
// with a raw receipt UUID can't reach a DRAFT/SUBMITTED report's still-in-progress receipt
// or an unfiled one.
describe("canAccessReceiptAsAuditor", () => {
  it("allows AUDITOR on a receipt filed on a DECIDED report (APPROVED or REJECTED)", async () => {
    const owner = await mkUser("owner-audit-decided");
    const approvedReport = await db.expenseReport.create({
      data: { name: "R-approved", ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date() },
    });
    const approvedReceipt = await mkReceipt(owner.id, { reportId: approvedReport.id });
    const rejectedReport = await db.expenseReport.create({
      data: { name: "R-rejected", ownerId: owner.id, status: ReportStatus.REJECTED, decidedAt: new Date() },
    });
    const rejectedReceipt = await mkReceipt(owner.id, { reportId: rejectedReport.id });

    expect(await canAccessReceiptAsAuditor({ id: "auditor-1", role: "AUDITOR" }, approvedReceipt)).toBe(true);
    expect(await canAccessReceiptAsAuditor({ id: "auditor-1", role: "AUDITOR" }, rejectedReceipt)).toBe(true);
  });

  it("denies AUDITOR on a DRAFT/SUBMITTED-report receipt and an unfiled receipt; denies non-AUDITOR roles outright", async () => {
    const owner = await mkUser("owner-audit-not-decided");
    const draftReport = await db.expenseReport.create({
      data: { name: "R-draft", ownerId: owner.id, status: ReportStatus.DRAFT },
    });
    const draftReceipt = await mkReceipt(owner.id, { reportId: draftReport.id });
    const submittedReport = await db.expenseReport.create({
      data: { name: "R-submitted", ownerId: owner.id, status: ReportStatus.SUBMITTED },
    });
    const submittedReceipt = await mkReceipt(owner.id, { reportId: submittedReport.id });
    const unfiledReceipt = await mkReceipt(owner.id, { reportId: null });
    const approvedReport = await db.expenseReport.create({
      data: { name: "R-approved-2", ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date() },
    });
    const approvedReceipt = await mkReceipt(owner.id, { reportId: approvedReport.id });

    expect(await canAccessReceiptAsAuditor({ id: "auditor-1", role: "AUDITOR" }, draftReceipt)).toBe(false);
    expect(await canAccessReceiptAsAuditor({ id: "auditor-1", role: "AUDITOR" }, submittedReceipt)).toBe(false);
    expect(await canAccessReceiptAsAuditor({ id: "auditor-1", role: "AUDITOR" }, unfiledReceipt)).toBe(false);
    // FINANCE/ADMIN/owner are unaffected by this fix - they still pass canAccessReceipt
    // unconditionally (unchanged) and never call into this function at all. A non-AUDITOR
    // role passed into this function directly (defensive check) always gets false,
    // regardless of the report's status.
    expect(await canAccessReceiptAsAuditor({ id: "employee-1", role: "EMPLOYEE" }, approvedReceipt)).toBe(false);
  });
});
