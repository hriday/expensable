import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";
import { reassignReceiptEntity } from "@/lib/reassign-entity";
import { defaultEntityId } from "@/lib/dimensions";
import { db as libDb } from "@/lib/db";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

function uniqueCode(prefix: string): string {
  return `${prefix}${Math.floor(Math.random() * 1_000_000)}`;
}

async function mkUser(tag: string, role: Role = Role.EMPLOYEE, managerId?: string) {
  return db.user.create({
    data: {
      entraOid: `reent-${tag}-${Date.now()}-${Math.random()}`,
      email: `reent-${tag}-${Date.now()}-${Math.random()}@reent.test`,
      displayName: tag,
      role,
      managerId: managerId ?? null,
    },
  });
}

async function mkEntity(tag: string, active = true) {
  return db.entity.create({
    data: { name: `reent-entity-${tag}-${Date.now()}-${Math.random()}`, code: uniqueCode("RE"), active },
  });
}

async function mkReport(opts: { ownerId: string; status?: ReportStatus; sageExportedAt?: Date | null }) {
  return db.expenseReport.create({
    data: {
      name: `reent-report-${Math.random()}`,
      ownerId: opts.ownerId,
      status: opts.status ?? ReportStatus.APPROVED,
      sageExportedAt: opts.sageExportedAt ?? null,
    },
  });
}

async function mkReceipt(opts: { ownerId: string; reportId?: string | null; entityId: string }) {
  return db.receipt.create({
    data: {
      ownerId: opts.ownerId,
      imagePath: "/nonexistent.jpg",
      source: ReceiptSource.WEB,
      entityId: opts.entityId,
      reportId: opts.reportId ?? null,
    },
  });
}

/**
 * See the identical pattern/comment in tests/db/recategorize.test.ts: a FINANCE-role user
 * who also owns a receipt/report would otherwise trip a later, unrelated test file's
 * blanket `deleteMany({ role: FINANCE })` cleanup against this shared test database.
 */
async function demoteFinanceOwner(ownerId: string) {
  await db.receipt.deleteMany({ where: { ownerId } });
  await db.expenseReport.deleteMany({ where: { ownerId } });
  await db.user.update({ where: { id: ownerId }, data: { role: Role.EMPLOYEE } });
}

describe("reassignReceiptEntity", () => {
  it("(a) FINANCE actor reassigns an unfiled receipt: entity changed, audited with names + postExport: false", async () => {
    const finance = await mkUser("finance-a", Role.FINANCE);
    const owner = await mkUser("owner-a");
    const from = await mkEntity("from-a");
    const to = await mkEntity("to-a");
    const receipt = await mkReceipt({ ownerId: owner.id, entityId: from.id });

    const result = await reassignReceiptEntity(finance.id, receipt.id, to.id);
    expect(result.postExport).toBe(false);
    expect(result.toEntityName).toBe(to.name);

    const updated = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(updated.entityId).toBe(to.id);

    const log = await db.auditLog.findFirst({ where: { targetId: receipt.id, action: "receipt.reassign_entity" } });
    expect(log).not.toBeNull();
    expect(log!.actorId).toBe(finance.id);
    expect(log!.detail).toEqual({
      fromEntityId: from.id,
      fromEntityName: from.name,
      toEntityId: to.id,
      toEntityName: to.name,
      postExport: false,
    });
  });

  it("(b) ADMIN actor succeeds on a filed (APPROVED) receipt", async () => {
    const admin = await mkUser("admin-b", Role.ADMIN);
    const owner = await mkUser("owner-b");
    const from = await mkEntity("from-b");
    const to = await mkEntity("to-b");
    const report = await mkReport({ ownerId: owner.id });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, entityId: from.id });

    const result = await reassignReceiptEntity(admin.id, receipt.id, to.id);
    expect(result.toEntityName).toBe(to.name);
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(updated.entityId).toBe(to.id);
  });

  it("(c) the owner's manager (approver) is DENIED with /not allowed/ — unlike recategorize, entity is a finance-only dimension", async () => {
    const manager = await mkUser("manager-c");
    const owner = await mkUser("owner-c", Role.EMPLOYEE, manager.id);
    const from = await mkEntity("from-c");
    const to = await mkEntity("to-c");
    const report = await mkReport({ ownerId: owner.id });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, entityId: from.id });

    await expect(reassignReceiptEntity(manager.id, receipt.id, to.id)).rejects.toThrow(/not allowed/);
    const unchanged = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(unchanged.entityId).toBe(from.id);
  });

  it("(d) a different EMPLOYEE and the receipt owner both fail with /not allowed/ (existence-hiding)", async () => {
    const owner = await mkUser("owner-d");
    const stranger = await mkUser("stranger-d");
    const from = await mkEntity("from-d");
    const to = await mkEntity("to-d");
    const receipt = await mkReceipt({ ownerId: owner.id, entityId: from.id });

    await expect(reassignReceiptEntity(stranger.id, receipt.id, to.id)).rejects.toThrow(/not allowed/);
    await expect(reassignReceiptEntity(owner.id, receipt.id, to.id)).rejects.toThrow(/not allowed/);

    const unchanged = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(unchanged.entityId).toBe(from.id);
  });

  it("a FINANCE user who owns the receipt is still rejected with /not allowed/ (no self-reassignment, mirrors recategorize)", async () => {
    const financeOwner = await mkUser("finance-owner-e", Role.FINANCE);
    const from = await mkEntity("from-e");
    const to = await mkEntity("to-e");
    const receipt = await mkReceipt({ ownerId: financeOwner.id, entityId: from.id });

    await expect(reassignReceiptEntity(financeOwner.id, receipt.id, to.id)).rejects.toThrow(/not allowed/);
    const unchanged = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(unchanged.entityId).toBe(from.id);

    await demoteFinanceOwner(financeOwner.id);
  });

  it("(f) an AUDITOR fails with /not allowed/", async () => {
    const auditor = await mkUser("auditor-f", Role.AUDITOR);
    const owner = await mkUser("owner-f");
    const from = await mkEntity("from-f");
    const to = await mkEntity("to-f");
    const receipt = await mkReceipt({ ownerId: owner.id, entityId: from.id });

    await expect(reassignReceiptEntity(auditor.id, receipt.id, to.id)).rejects.toThrow(/not allowed/);
  });

  it("(g) reassigning to the same entity is rejected with /already/", async () => {
    const finance = await mkUser("finance-g", Role.FINANCE);
    const owner = await mkUser("owner-g");
    const from = await mkEntity("from-g");
    const receipt = await mkReceipt({ ownerId: owner.id, entityId: from.id });

    await expect(reassignReceiptEntity(finance.id, receipt.id, from.id)).rejects.toThrow(/already/);
  });

  it("(h) an inactive target entity is rejected with /invalid entity/", async () => {
    const finance = await mkUser("finance-h", Role.FINANCE);
    const owner = await mkUser("owner-h");
    const from = await mkEntity("from-h");
    const inactive = await mkEntity("inactive-h", false);
    const receipt = await mkReceipt({ ownerId: owner.id, entityId: from.id });

    await expect(reassignReceiptEntity(finance.id, receipt.id, inactive.id)).rejects.toThrow(/invalid entity/);
  });

  it("(i) succeeds regardless of receipt/report status: unfiled, DRAFT, SUBMITTED, APPROVED, REJECTED all allowed", async () => {
    const finance = await mkUser("finance-i", Role.FINANCE);
    const owner = await mkUser("owner-i");
    const to = await mkEntity("to-i");

    // Unfiled
    const unfiledFrom = await mkEntity("unfiled-from-i");
    const unfiledReceipt = await mkReceipt({ ownerId: owner.id, entityId: unfiledFrom.id });
    await expect(reassignReceiptEntity(finance.id, unfiledReceipt.id, to.id)).resolves.toBeDefined();

    for (const status of [ReportStatus.DRAFT, ReportStatus.SUBMITTED, ReportStatus.APPROVED, ReportStatus.REJECTED]) {
      const from = await mkEntity(`from-${status}-i`);
      const report = await mkReport({ ownerId: owner.id, status });
      const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, entityId: from.id });
      await expect(reassignReceiptEntity(finance.id, receipt.id, to.id)).resolves.toBeDefined();
      const updated = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
      expect(updated.entityId).toBe(to.id);
    }
  });

  it("(j) an exported report's receipt succeeds with postExport: true in both the return value and the audit detail", async () => {
    const finance = await mkUser("finance-j", Role.FINANCE);
    const owner = await mkUser("owner-j");
    const from = await mkEntity("from-j");
    const to = await mkEntity("to-j");
    const report = await mkReport({ ownerId: owner.id, sageExportedAt: new Date("2031-01-01") });
    const receipt = await mkReceipt({ ownerId: owner.id, reportId: report.id, entityId: from.id });

    const result = await reassignReceiptEntity(finance.id, receipt.id, to.id);
    expect(result.postExport).toBe(true);

    const log = await db.auditLog.findFirst({ where: { targetId: receipt.id, action: "receipt.reassign_entity" } });
    expect(log!.detail).toEqual({
      fromEntityId: from.id,
      fromEntityName: from.name,
      toEntityId: to.id,
      toEntityName: to.name,
      postExport: true,
    });
  });

  it("rejects an unknown receipt id with /not found/", async () => {
    const finance = await mkUser("finance-notfound", Role.FINANCE);
    const to = await mkEntity("to-notfound");
    await expect(reassignReceiptEntity(finance.id, "does-not-exist", to.id)).rejects.toThrow(/not found/);
  });

  it("under concurrent reassignment, exactly one call succeeds, the loser rejects with /locked/, and only one audit row is written", async () => {
    const finance = await mkUser("finance-race", Role.FINANCE);
    const owner = await mkUser("owner-race");
    const from = await mkEntity("from-race");
    const toA = await mkEntity("to-race-a");
    const toB = await mkEntity("to-race-b");
    const receipt = await mkReceipt({ ownerId: owner.id, entityId: from.id });

    // Warm the shared @/lib/db pool with two connections first — same rationale as the
    // identical block in tests/db/recategorize.test.ts: without it, the two "concurrent"
    // calls below can end up fully serialized against a cold pool, missing the
    // conditional-updateMany race guard entirely. Deliberately not $disconnect()-ed after
    // (same reasoning as recategorize.test.ts).
    await Promise.all([libDb.$queryRaw`SELECT 1`, libDb.$queryRaw`SELECT 1`]);

    const results = await Promise.allSettled([
      reassignReceiptEntity(finance.id, receipt.id, toA.id),
      reassignReceiptEntity(finance.id, receipt.id, toB.id),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason.message).toMatch(/locked/);

    const audits = await db.auditLog.findMany({
      where: { targetType: "Receipt", targetId: receipt.id, action: "receipt.reassign_entity" },
    });
    expect(audits).toHaveLength(1);
  });

  it("defaultEntityId() still resolves after this file's mkEntity fixtures (sanity check, no shared-default mutation)", async () => {
    await expect(defaultEntityId()).resolves.toBeTypeOf("string");
  });
});
