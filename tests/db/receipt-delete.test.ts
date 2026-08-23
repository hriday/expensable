import { describe, it, expect, afterAll, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";
import { deleteReceipt } from "@/lib/receipts";
import { defaultEntityId } from "@/lib/dimensions";
import { db as libDb } from "@/lib/db";

const db = new PrismaClient();

let tmpDir: string;
const origReceiptsDir = process.env.RECEIPTS_DIR;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-delete-test-"));
  process.env.RECEIPTS_DIR = tmpDir;
});

afterAll(async () => {
  process.env.RECEIPTS_DIR = origReceiptsDir;
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  await db.$disconnect();
});

async function mkUser(tag: string, overrides: Record<string, unknown> = {}) {
  return db.user.create({
    data: {
      entraOid: `rd-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@rd.test`,
      displayName: tag,
      ...overrides,
    },
  });
}

/** Writes a real file under tmpDir and returns its absolute path, mirroring how
 * storeReceiptUpload lays out receipts (a per-user subdirectory isn't required for these
 * tests — the function under test only ever reads `imagePath` off the row). */
function writeTmpImage(name: string): string {
  const filePath = path.join(tmpDir, `${name}-${Date.now()}-${Math.random()}.jpg`);
  fs.writeFileSync(filePath, Buffer.from(`fake-image-bytes-${name}-${Math.random()}`));
  return filePath;
}

async function mkReceipt(ownerId: string, overrides: Record<string, unknown> = {}) {
  return db.receipt.create({
    data: {
      ownerId,
      imagePath: writeTmpImage("receipt"),
      source: ReceiptSource.WEB,
      entityId: await defaultEntityId(),
      merchant: "Test Merchant",
      ...overrides,
    },
  });
}

describe("deleteReceipt", () => {
  it("(a) owner deletes an unfiled receipt: row + line items + taxes gone, receipt.delete audit row, image file removed", async () => {
    const owner = await mkUser("owner-a");
    const receipt = await mkReceipt(owner.id, {
      lineItems: { create: [{ description: "Item", quantity: "1", amount: "10.00" }] },
      taxes: { create: [{ type: "HST", amount: "1.30" }] },
    });
    expect(fs.existsSync(receipt.imagePath)).toBe(true);

    await deleteReceipt(owner.id, receipt.id);

    const gone = await db.receipt.findUnique({ where: { id: receipt.id } });
    expect(gone).toBeNull();

    const lineItems = await db.receiptLineItem.findMany({ where: { receiptId: receipt.id } });
    expect(lineItems).toHaveLength(0);
    const taxes = await db.receiptTax.findMany({ where: { receiptId: receipt.id } });
    expect(taxes).toHaveLength(0);

    const audit = await db.auditLog.findFirst({
      where: { targetType: "Receipt", targetId: receipt.id, action: "receipt.delete" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.actorId).toBe(owner.id);
    expect(audit?.detail).toEqual({
      merchant: "Test Merchant",
      source: ReceiptSource.WEB,
      scanStatus: receipt.scanStatus,
      imagePath: receipt.imagePath,
    });

    expect(fs.existsSync(receipt.imagePath)).toBe(false);
  });

  it("(b) a filed receipt (DRAFT report) is rejected with /locked/, row survives, audit rolled back", async () => {
    const owner = await mkUser("owner-b");
    const report = await db.expenseReport.create({ data: { name: "R-b", ownerId: owner.id, status: ReportStatus.DRAFT } });
    const receipt = await mkReceipt(owner.id, { reportId: report.id });

    await expect(deleteReceipt(owner.id, receipt.id)).rejects.toThrow(/locked/);

    const stillThere = await db.receipt.findUnique({ where: { id: receipt.id } });
    expect(stillThere).not.toBeNull();
    expect(stillThere?.reportId).toBe(report.id);
    expect(fs.existsSync(receipt.imagePath)).toBe(true);

    const audit = await db.auditLog.findFirst({
      where: { targetType: "Receipt", targetId: receipt.id, action: "receipt.delete" },
    });
    expect(audit).toBeNull();
  });

  it("(c) hides existence from a non-owner, including FINANCE and ADMIN, with /not found/", async () => {
    const owner = await mkUser("owner-c");
    const stranger = await mkUser("stranger-c");
    const finance = await mkUser("finance-c", { role: Role.FINANCE });
    const admin = await mkUser("admin-c", { role: Role.ADMIN });
    const receipt = await mkReceipt(owner.id);

    await expect(deleteReceipt(stranger.id, receipt.id)).rejects.toThrow(/not found/);
    await expect(deleteReceipt(finance.id, receipt.id)).rejects.toThrow(/not found/);
    await expect(deleteReceipt(admin.id, receipt.id)).rejects.toThrow(/not found/);

    const stillThere = await db.receipt.findUnique({ where: { id: receipt.id } });
    expect(stillThere).not.toBeNull();
  });

  it("(d) rejects an unknown receipt id with /not found/", async () => {
    const owner = await mkUser("owner-d");
    await expect(deleteReceipt(owner.id, "does-not-exist")).rejects.toThrow(/not found/);
  });

  it("(e) under a concurrent file-onto-report vs delete, exactly one wins cleanly", async () => {
    const owner = await mkUser("owner-e");
    const report = await db.expenseReport.create({ data: { name: "R-e", ownerId: owner.id, status: ReportStatus.DRAFT } });
    const receipt = await mkReceipt(owner.id, { scanStatus: "SCANNED" });

    // Warm the shared @/lib/db pool first — same pattern as tests/db/reassign-entity.test.ts
    // and tests/db/dual-approval.test.ts, so the two "concurrent" calls below actually race
    // instead of serializing against a cold connection pool.
    await Promise.all([libDb.$queryRaw`SELECT 1`, libDb.$queryRaw`SELECT 1`]);

    const fileOntoReport = () =>
      libDb.receipt.updateMany({ where: { id: receipt.id, reportId: null }, data: { reportId: report.id } });

    const results = await Promise.allSettled([fileOntoReport(), deleteReceipt(owner.id, receipt.id)]);
    const [fileResult, deleteResult] = results;

    if (fileResult.status === "fulfilled" && fileResult.value.count === 1) {
      // The attach won: the receipt must still exist, filed on the report, and the delete
      // attempt must have been rejected as locked (the conditional deleteMany inside
      // deleteReceipt matched zero rows once the attach's update had already landed).
      expect(deleteResult.status).toBe("rejected");
      expect((deleteResult as PromiseRejectedResult).reason.message).toMatch(/locked/);

      const stillThere = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
      expect(stillThere.reportId).toBe(report.id);
    } else {
      // The delete won: the receipt is gone, and the attach update matched zero rows (the
      // receipt no longer exists to update).
      expect(deleteResult.status).toBe("fulfilled");
      if (fileResult.status === "fulfilled") {
        expect(fileResult.value.count).toBe(0);
      }

      const gone = await db.receipt.findUnique({ where: { id: receipt.id } });
      expect(gone).toBeNull();
    }
  });

  it("(f) an image-unlink failure (nonexistent path) does not throw", async () => {
    const owner = await mkUser("owner-f");
    const receipt = await mkReceipt(owner.id, { imagePath: path.join(tmpDir, "does-not-exist.jpg") });
    expect(fs.existsSync(receipt.imagePath)).toBe(false);

    await expect(deleteReceipt(owner.id, receipt.id)).resolves.toBeUndefined();

    const gone = await db.receipt.findUnique({ where: { id: receipt.id } });
    expect(gone).toBeNull();
  });
});
