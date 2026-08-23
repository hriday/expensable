import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { seedDemoData } from "../../prisma/seed";

const db = new PrismaClient();

describe("seedDemoData", () => {
  let tmpReceiptsDir: string;
  let originalReceiptsDir: string | undefined;

  beforeAll(() => {
    tmpReceiptsDir = fs.mkdtempSync(path.join(os.tmpdir(), "demo-receipts-"));
    originalReceiptsDir = process.env.RECEIPTS_DIR;
    process.env.RECEIPTS_DIR = tmpReceiptsDir;
  });

  afterAll(async () => {
    if (originalReceiptsDir === undefined) delete process.env.RECEIPTS_DIR;
    else process.env.RECEIPTS_DIR = originalReceiptsDir;
    fs.rmSync(tmpReceiptsDir, { recursive: true, force: true });
    await db.$disconnect();
  });

  it("is idempotent: running it twice does not duplicate users, receipts, or reports", async () => {
    const first = await seedDemoData(db);
    const second = await seedDemoData(db);

    expect(second.bob.id).toBe(first.bob.id);
    expect(second.alice.id).toBe(first.alice.id);
    expect(second.carol.id).toBe(first.carol.id);
    expect(second.admin.id).toBe(first.admin.id);
    expect(second.receipt1.id).toBe(first.receipt1.id);
    expect(second.receipt2.id).toBe(first.receipt2.id);
    expect(second.receipt3.id).toBe(first.receipt3.id);
    expect(second.draftReport.id).toBe(first.draftReport.id);
    expect(second.submittedReport.id).toBe(first.submittedReport.id);

    await expect(db.user.count({ where: { email: "alice@example.com" } })).resolves.toBe(1);
    await expect(db.user.count({ where: { email: "bob@example.com" } })).resolves.toBe(1);
    await expect(db.user.count({ where: { email: "carol@example.com" } })).resolves.toBe(1);
    await expect(db.receipt.count({ where: { ownerId: first.alice.id } })).resolves.toBe(3);
    await expect(db.expenseReport.count({ where: { ownerId: first.alice.id } })).resolves.toBe(2);

    // Alice reports to Bob.
    expect(second.alice.managerId).toBe(first.bob.id);

    // Receipt <-> report linkage is stable across reseeds.
    const receipt1Fresh = await db.receipt.findUniqueOrThrow({ where: { id: first.receipt1.id } });
    const receipt2Fresh = await db.receipt.findUniqueOrThrow({ where: { id: first.receipt2.id } });
    expect(receipt1Fresh.reportId).toBe(first.submittedReport.id);
    expect(receipt2Fresh.reportId).toBe(first.draftReport.id);

    // The generated SVG receipt images exist on disk.
    expect(fs.existsSync(receipt1Fresh.imagePath)).toBe(true);
    expect(fs.existsSync(receipt2Fresh.imagePath)).toBe(true);
  });
});
