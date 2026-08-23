import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";
import { recategorizeReceipt } from "@/lib/recategorize";
import { defaultEntityId } from "@/lib/dimensions";
import { db as libDb } from "@/lib/db";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, role: Role = Role.EMPLOYEE, managerId?: string) {
  return db.user.create({
    data: {
      entraOid: `recat-${tag}-${Date.now()}-${Math.random()}`,
      email: `recat-${tag}-${Date.now()}-${Math.random()}@recat.test`,
      displayName: tag,
      role,
      managerId: managerId ?? null,
    },
  });
}

async function mkCategory(tag: string, active = true) {
  return db.category.create({
    data: { name: `recat-category-${tag}-${Date.now()}-${Math.random()}`, description: "test category", active },
  });
}

async function mkReport(opts: {
  ownerId: string;
  status?: ReportStatus;
  sageExportedAt?: Date | null;
}) {
  return db.expenseReport.create({
    data: {
      name: `recat-report-${Math.random()}`,
      ownerId: opts.ownerId,
      status: opts.status ?? ReportStatus.APPROVED,
      sageExportedAt: opts.sageExportedAt ?? null,
    },
  });
}

async function mkReceipt(opts: { ownerId: string; reportId?: string | null; categoryId?: string | null }) {
  return db.receipt.create({
    data: {
      ownerId: opts.ownerId,
      imagePath: "/nonexistent.jpg",
      source: ReceiptSource.WEB,
      entityId: await defaultEntityId(),
      reportId: opts.reportId ?? null,
      categoryId: opts.categoryId ?? null,
    },
  });
}

/**
 * The self-recategorization test below needs a FINANCE-role user who also owns a
 * report/receipt. Left as-is, that user's owned rows would trip the Receipt/ExpenseReport
 * FK the next time some other db test file's blanket `deleteMany({ role: FINANCE })` runs
 * against this shared test database (see the identical pattern/comment in
 * tests/db/decide.test.ts). Demote and unlink it once the test is done asserting.
 */
async function demoteFinanceOwner(ownerId: string) {
  await db.receipt.deleteMany({ where: { ownerId } });
  await db.expenseReport.deleteMany({ where: { ownerId } });
  await db.user.update({ where: { id: ownerId }, data: { role: Role.EMPLOYEE } });
}

describe("recategorizeReceipt", () => {
  it("(a) FINANCE actor recategorizes a receipt on an APPROVED report: category changed, audited with names + postExport: false", async () => {
    const finance = await mkUser("finance-a", Role.FINANCE);
    const owner = await mkUser("owner-a");
    const from = await mkCategory("from-a");
    const to = await mkCategory("to-a");
    const report = await mkReport({ ownerId: owner.id });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, categoryId: from.id });

    const result = await recategorizeReceipt(finance.id, receipt.id, to.id);
    expect(result.postExport).toBe(false);
    expect(result.toCategoryName).toBe(to.name);

    const updated = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(updated.categoryId).toBe(to.id);

    const log = await db.auditLog.findFirst({ where: { targetId: receipt.id, action: "receipt.recategorize" } });
    expect(log).not.toBeNull();
    expect(log!.actorId).toBe(finance.id);
    // Exact key set per the binding contract — nothing beyond these five fields (no
    // reportId, no extras).
    expect(log!.detail).toEqual({
      fromCategoryId: from.id,
      fromCategoryName: from.name,
      toCategoryId: to.id,
      toCategoryName: to.name,
      postExport: false,
    });
  });

  it("(b) the owner's manager (approver) succeeds", async () => {
    const manager = await mkUser("manager-b");
    const owner = await mkUser("owner-b", Role.EMPLOYEE, manager.id);
    const from = await mkCategory("from-b");
    const to = await mkCategory("to-b");
    const report = await mkReport({ ownerId: owner.id });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, categoryId: from.id });

    const result = await recategorizeReceipt(manager.id, receipt.id, to.id);
    expect(result.toCategoryName).toBe(to.name);

    const updated = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(updated.categoryId).toBe(to.id);
  });

  it("(c) a different EMPLOYEE and the owner both fail with /not allowed/ (existence-hiding)", async () => {
    const owner = await mkUser("owner-c");
    const stranger = await mkUser("stranger-c");
    const from = await mkCategory("from-c");
    const to = await mkCategory("to-c");
    const report = await mkReport({ ownerId: owner.id });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, categoryId: from.id });

    await expect(recategorizeReceipt(stranger.id, receipt.id, to.id)).rejects.toThrow(/not allowed/);
    await expect(recategorizeReceipt(owner.id, receipt.id, to.id)).rejects.toThrow(/not allowed/);

    const unchanged = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(unchanged.categoryId).toBe(from.id);
  });

  it("(d) a DRAFT-report receipt is rejected with /not eligible/", async () => {
    const finance = await mkUser("finance-d", Role.FINANCE);
    const owner = await mkUser("owner-d");
    const from = await mkCategory("from-d");
    const to = await mkCategory("to-d");
    const report = await mkReport({ ownerId: owner.id, status: ReportStatus.DRAFT });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, categoryId: from.id });

    await expect(recategorizeReceipt(finance.id, receipt.id, to.id)).rejects.toThrow(/not eligible/);
  });

  it("(e) an inactive target category is rejected with /invalid category/", async () => {
    const finance = await mkUser("finance-e", Role.FINANCE);
    const owner = await mkUser("owner-e");
    const from = await mkCategory("from-e");
    const inactive = await mkCategory("inactive-e", false);
    const report = await mkReport({ ownerId: owner.id });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, categoryId: from.id });

    await expect(recategorizeReceipt(finance.id, receipt.id, inactive.id)).rejects.toThrow(/invalid category/);
  });

  it("(f) recategorizing to the same category is rejected with /already/", async () => {
    const finance = await mkUser("finance-f", Role.FINANCE);
    const owner = await mkUser("owner-f");
    const from = await mkCategory("from-f");
    const report = await mkReport({ ownerId: owner.id });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, categoryId: from.id });

    await expect(recategorizeReceipt(finance.id, receipt.id, from.id)).rejects.toThrow(/already/);
  });

  it("(g) an exported report succeeds with postExport: true in both the return value and the audit detail", async () => {
    const finance = await mkUser("finance-g", Role.FINANCE);
    const owner = await mkUser("owner-g");
    const from = await mkCategory("from-g");
    const to = await mkCategory("to-g");
    const report = await mkReport({ ownerId: owner.id, sageExportedAt: new Date("2031-01-01") });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, categoryId: from.id });

    const result = await recategorizeReceipt(finance.id, receipt.id, to.id);
    expect(result.postExport).toBe(true);

    const log = await db.auditLog.findFirst({ where: { targetId: receipt.id, action: "receipt.recategorize" } });
    expect(log!.detail).toEqual({
      fromCategoryId: from.id,
      fromCategoryName: from.name,
      toCategoryId: to.id,
      toCategoryName: to.name,
      postExport: true,
    });
  });

  it("a FINANCE user who owns the report is still rejected with /not allowed/ (no self-recategorization)", async () => {
    const financeOwner = await mkUser("finance-owner-i", Role.FINANCE);
    const from = await mkCategory("from-i");
    const to = await mkCategory("to-i");
    const report = await mkReport({ ownerId: financeOwner.id });
    const receipt = await mkReceipt({ ownerId: financeOwner.id, reportId: report.id, categoryId: from.id });

    await expect(recategorizeReceipt(financeOwner.id, receipt.id, to.id)).rejects.toThrow(/not allowed/);

    const unchanged = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(unchanged.categoryId).toBe(from.id);

    await demoteFinanceOwner(financeOwner.id);
  });

  it("(h) an AUDITOR fails with /not allowed/", async () => {
    const auditor = await mkUser("auditor-h", Role.AUDITOR);
    const owner = await mkUser("owner-h");
    const from = await mkCategory("from-h");
    const to = await mkCategory("to-h");
    const report = await mkReport({ ownerId: owner.id });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, categoryId: from.id });

    await expect(recategorizeReceipt(auditor.id, receipt.id, to.id)).rejects.toThrow(/not allowed/);
  });

  it("rejects an unknown receipt id with /not found/", async () => {
    const finance = await mkUser("finance-notfound", Role.FINANCE);
    const to = await mkCategory("to-notfound");
    await expect(recategorizeReceipt(finance.id, "does-not-exist", to.id)).rejects.toThrow(/not found/);
  });

  it("under concurrent recategorize, exactly one call succeeds, the loser rejects with /locked/, and only one audit row is written", async () => {
    const finance = await mkUser("finance-race", Role.FINANCE);
    const owner = await mkUser("owner-race");
    const from = await mkCategory("from-race");
    const toA = await mkCategory("to-race-a");
    const toB = await mkCategory("to-race-b");
    const report = await mkReport({ ownerId: owner.id });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, categoryId: from.id });

    // recategorizeReceipt (@/lib/recategorize) reads through a different PrismaClient
    // instance (the app's `@/lib/db` singleton) than this file's own `db`. That pool is
    // otherwise cold at this point in the file — every prior test here only ever ran one
    // transaction at a time — so without warming it, the two "concurrent" calls below can
    // end up fully serialized (the second's connection isn't ready until well after the
    // first has already committed), which would make the second call succeed trivially
    // against already-updated state rather than exercising the conditional-updateMany race
    // guard at all. Two extra warm connections are enough to get two ready alongside
    // whatever's already idle from prior tests in this file. Deliberately NOT
    // `$disconnect()`-ed afterward: `@/lib/db`'s `globalForPrisma.prisma` caching means this
    // is the same client instance every other test file in this run also imports (vitest
    // config has `fileParallelism: false`, but that only serializes *when* files run, not
    // whether the process-wide global survives between them) — tearing it down here was
    // observed to intermittently break later, unrelated test files.
    await Promise.all([libDb.$queryRaw`SELECT 1`, libDb.$queryRaw`SELECT 1`]);

    const results = await Promise.allSettled([
      recategorizeReceipt(finance.id, receipt.id, toA.id),
      recategorizeReceipt(finance.id, receipt.id, toB.id),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason.message).toMatch(/locked/);

    const audits = await db.auditLog.findMany({
      where: { targetType: "Receipt", targetId: receipt.id, action: "receipt.recategorize" },
    });
    expect(audits).toHaveLength(1);
  });
});
