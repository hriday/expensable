import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, ScanStatus, Role } from "@prisma/client";
import { Worker } from "bullmq";
import { createReport, submitReport, reopenReport } from "@/lib/reports";
import { resolveApprovers } from "@/lib/approvals";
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

// Every receipt fed into submitReport needs a category to pass assertReceiptsSubmittable
// (Plan 11 Task 2). Tests that care about a *different* rejection reason (not-scanned, no
// reason, FX-pending, etc.) still need a category so they don't trip on this check first —
// so mkReceipt defaults to a shared category unless a test explicitly overrides it (e.g. to
// null, to exercise the category rule itself).
let defaultCategoryId: string | null = null;
async function ensureDefaultCategory(): Promise<string> {
  if (!defaultCategoryId) {
    const category = await db.category.create({
      data: { name: `sb-default-category-${Date.now()}-${Math.random()}`, description: "test category" },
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

describe("resolveApprovers", () => {
  beforeAll(async () => {
    // Approver-resolution assertions here are exact, so clear out any FINANCE users
    // left behind by other db test files sharing this database within the same run.
    await db.user.deleteMany({ where: { role: Role.FINANCE } });
  });

  it("returns the owner's manager when managerId is set", async () => {
    const manager = await mkUser("mgrA");
    const owner = await mkUser("ownerA", { managerId: manager.id });

    const approvers = await resolveApprovers(owner.id);

    expect(approvers.map((a) => a.id)).toEqual([manager.id]);
  });

  it("returns all FINANCE users when no manager is set", async () => {
    const owner = await mkUser("ownerB");
    const finance1 = await mkUser("finB1", { role: Role.FINANCE });
    const finance2 = await mkUser("finB2", { role: Role.FINANCE });

    const approvers = await resolveApprovers(owner.id);

    expect(approvers.map((a) => a.id).sort()).toEqual([finance1.id, finance2.id].sort());
  });

  it("returns [] when neither a manager nor any FINANCE user exists", async () => {
    const owner = await mkUser("ownerC");
    await db.user.deleteMany({ where: { role: Role.FINANCE } });

    const approvers = await resolveApprovers(owner.id);

    expect(approvers).toEqual([]);
  });
});

describe("submitReport", () => {
  it("flips a valid DRAFT report to SUBMITTED, sets submittedAt, and audits", async () => {
    const manager = await mkUser("mgrSubmit");
    const owner = await mkUser("ownerSubmit", { managerId: manager.id });
    const report = await createReport(owner.id, { name: "Trip" });
    await mkReceipt(owner.id, {
      reportId: report.id,
      scanStatus: ScanStatus.SCANNED,
      reason: "client dinner",
      total: "10.00",
    });

    const submitted = await submitReport(owner.id, report.id);

    expect(submitted.status).toBe(ReportStatus.SUBMITTED);
    expect(submitted.submittedAt).not.toBeNull();

    const audit = await db.auditLog.findFirst({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.submit" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.actorId).toBe(owner.id);
  });

  it("rejects submitting a report with no receipts", async () => {
    const manager = await mkUser("mgrEmpty");
    const owner = await mkUser("ownerEmpty", { managerId: manager.id });
    const report = await createReport(owner.id, { name: "Empty" });

    await expect(submitReport(owner.id, report.id)).rejects.toThrow(/at least one receipt/);
  });

  it("rejects submitting when a receipt is not yet scanned", async () => {
    const manager = await mkUser("mgrPending");
    const owner = await mkUser("ownerPending", { managerId: manager.id });
    const report = await createReport(owner.id, { name: "Pending" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.PENDING, reason: "x" });

    await expect(submitReport(owner.id, report.id)).rejects.toThrow(/still being scanned|not scanned/);
  });

  it("rejects submitting when a receipt is missing a reason", async () => {
    const manager = await mkUser("mgrReason");
    const owner = await mkUser("ownerReason", { managerId: manager.id });
    const report = await createReport(owner.id, { name: "NoReason" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: null });

    await expect(submitReport(owner.id, report.id)).rejects.toThrow(/reason/);
  });

  it("rejects submitting when a receipt has no category, and succeeds once one is assigned", async () => {
    const manager = await mkUser("mgrCategory");
    const owner = await mkUser("ownerCategory", { managerId: manager.id });
    const report = await createReport(owner.id, { name: "NoCategory" });
    const receipt = await mkReceipt(owner.id, {
      reportId: report.id,
      scanStatus: ScanStatus.SCANNED,
      reason: "client dinner",
      total: "10.00",
      categoryId: null,
    });

    await expect(submitReport(owner.id, report.id)).rejects.toThrow(
      "every receipt needs a category before you can submit"
    );

    const category = await ensureDefaultCategory();
    await db.receipt.update({ where: { id: receipt.id }, data: { categoryId: category } });

    const submitted = await submitReport(owner.id, report.id);
    expect(submitted.status).toBe(ReportStatus.SUBMITTED);
  });

  it("rejects submitting when no approver can be resolved", async () => {
    const owner = await mkUser("ownerNoApprover");
    await db.user.deleteMany({ where: { role: Role.FINANCE } });
    const report = await createReport(owner.id, { name: "NoApprover" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x" });

    await expect(submitReport(owner.id, report.id)).rejects.toThrow(/no approver/);
  });

  it("rejects self-submit for a manager-less FINANCE user who is the only resolvable approver", async () => {
    // resolveApprovers falls back to "every FINANCE user" for a manager-less owner. If
    // that owner is themself the only FINANCE user, they resolve as their own (sole)
    // approver — which must not count, since self-approval isn't allowed.
    await db.user.deleteMany({ where: { role: Role.FINANCE } });
    const owner = await mkUser("ownerSoleFinance", { role: Role.FINANCE });
    const report = await createReport(owner.id, { name: "SoleFinance" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x" });

    await expect(submitReport(owner.id, report.id)).rejects.toThrow(/no approver/);

    // Demote/unlink so this FINANCE-role owner (with its report/receipt) doesn't trip
    // a blanket `deleteMany({ role: FINANCE })` elsewhere in this shared test database.
    await db.receipt.deleteMany({ where: { ownerId: owner.id } });
    await db.expenseReport.deleteMany({ where: { ownerId: owner.id } });
    await db.user.update({ where: { id: owner.id }, data: { role: Role.EMPLOYEE } });
  });

  it("rejects submitting when a non-CAD receipt has no homeAmount yet (FX conversion pending)", async () => {
    const manager = await mkUser("mgrFxPending");
    const owner = await mkUser("ownerFxPending", { managerId: manager.id });
    const report = await createReport(owner.id, { name: "FxPending" });
    await mkReceipt(owner.id, {
      reportId: report.id,
      scanStatus: ScanStatus.SCANNED,
      reason: "hotel",
      currency: "USD",
      total: "100.00",
      homeAmount: null,
      merchant: "Hotel Co",
    });

    await expect(submitReport(owner.id, report.id)).rejects.toThrow(/exchange rate/);
  });

  it("allows submitting a non-CAD receipt once homeAmount has been set", async () => {
    const manager = await mkUser("mgrFxReady");
    const owner = await mkUser("ownerFxReady", { managerId: manager.id });
    const report = await createReport(owner.id, { name: "FxReady" });
    await mkReceipt(owner.id, {
      reportId: report.id,
      scanStatus: ScanStatus.SCANNED,
      reason: "hotel",
      currency: "USD",
      total: "100.00",
      homeAmount: "138.50",
      merchant: "Hotel Co",
    });

    const submitted = await submitReport(owner.id, report.id);
    expect(submitted.status).toBe(ReportStatus.SUBMITTED);
  });

  it("rejects submit from a non-owner", async () => {
    const manager = await mkUser("mgrNonOwner");
    const owner = await mkUser("ownerNonOwner", { managerId: manager.id });
    const other = await mkUser("otherNonOwner");
    const report = await createReport(owner.id, { name: "NotYours" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x" });

    await expect(submitReport(other.id, report.id)).rejects.toThrow(/not allowed/);
  });

  it("rejects re-submitting a report that isn't DRAFT", async () => {
    const manager = await mkUser("mgrLocked");
    const owner = await mkUser("ownerLocked", { managerId: manager.id });
    const report = await db.expenseReport.create({
      data: { name: "Already", ownerId: owner.id, status: ReportStatus.SUBMITTED },
    });

    await expect(submitReport(owner.id, report.id)).rejects.toThrow(/locked/);
  });

  it("enqueues a report-submitted email job", async () => {
    const manager = await mkUser("mgrQueue");
    const owner = await mkUser("ownerQueue", { managerId: manager.id });
    const report = await createReport(owner.id, { name: "QueueMe" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x" });

    const received: { kind: string; reportId: string }[] = [];
    const worker = new Worker(
      QUEUE_EMAIL,
      async (job) => {
        received.push(job.data);
      },
      { connection: connectionOptions() }
    );
    await worker.waitUntilReady();

    await submitReport(owner.id, report.id);
    await new Promise((r) => setTimeout(r, 1500));

    expect(received).toContainEqual({ kind: "report-submitted", reportId: report.id });
    await worker.close();
  }, 15000);

  it("under concurrent submission, exactly one call succeeds and the report ends SUBMITTED once", async () => {
    const manager = await mkUser("mgrConcurrent");
    const owner = await mkUser("ownerConcurrent", { managerId: manager.id });
    const report = await createReport(owner.id, { name: "RaceMe" });
    await mkReceipt(owner.id, { reportId: report.id, scanStatus: ScanStatus.SCANNED, reason: "x" });

    const results = await Promise.allSettled([
      submitReport(owner.id, report.id),
      submitReport(owner.id, report.id),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason.message).toMatch(/locked/);

    const final = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(final.status).toBe(ReportStatus.SUBMITTED);

    const audits = await db.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.submit" },
    });
    expect(audits).toHaveLength(1);
  });
});

describe("reopenReport", () => {
  it("moves a REJECTED report back to DRAFT for its owner and audits", async () => {
    const owner = await mkUser("ownerReopen");
    const report = await db.expenseReport.create({
      data: { name: "Rej", ownerId: owner.id, status: ReportStatus.REJECTED },
    });

    const reopened = await reopenReport(owner.id, report.id);

    expect(reopened.status).toBe(ReportStatus.DRAFT);
    const audit = await db.auditLog.findFirst({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.reopen" },
    });
    expect(audit).not.toBeNull();
  });

  it("rejects reopen from a non-owner", async () => {
    const owner = await mkUser("ownerReopen2");
    const other = await mkUser("otherReopen2");
    const report = await db.expenseReport.create({
      data: { name: "Rej2", ownerId: owner.id, status: ReportStatus.REJECTED },
    });

    await expect(reopenReport(other.id, report.id)).rejects.toThrow(/not allowed/);
  });

  it("rejects reopen of a report that isn't REJECTED", async () => {
    const owner = await mkUser("ownerReopen3");
    const report = await createReport(owner.id, { name: "Draft3" });

    await expect(reopenReport(owner.id, report.id)).rejects.toThrow();
  });
});
