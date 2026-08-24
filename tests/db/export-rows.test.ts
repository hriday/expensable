import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, Role, TaxType } from "@prisma/client";
import { loadExportRows } from "@/lib/export/rows";
import { defaultEntityId } from "@/lib/dimensions";

const db = new PrismaClient();
afterAll(async () => {
  await db.$disconnect();
});

function uniqueCode(prefix: string): string {
  return `${prefix}${Math.floor(Math.random() * 1_000_000)}`;
}

async function mkUser(tag: string) {
  return db.user.create({
    data: { email: `export-rows-${tag}-${Date.now()}-${Math.random()}@rows.test`, displayName: tag, role: Role.EMPLOYEE },
  });
}

describe("loadExportRows", () => {
  it("returns one row per receipt on an APPROVED report, with glCode/cadAmount/taxCad/entityCode/owner", async () => {
    const category = await db.category.create({
      data: { name: `export-rows-cat-${Date.now()}-${Math.random()}`, description: "coffee", glCode: "6200" },
    });
    const entity = await db.entity.create({
      data: { name: `export-rows-entity-${Date.now()}-${Math.random()}`, code: uniqueCode("ER"), active: true },
    });
    const owner = await mkUser("owner");

    const report = await db.expenseReport.create({
      data: {
        name: `Export Rows Report ${Math.random()}`,
        ownerId: owner.id,
        status: ReportStatus.APPROVED,
        decidedAt: new Date("2031-06-01T00:00:00.000Z"),
      },
    });

    const receipt = await db.receipt.create({
      data: {
        imagePath: "/nonexistent.jpg",
        source: ReceiptSource.WEB,
        ownerId: owner.id,
        entityId: entity.id,
        reportId: report.id,
        categoryId: category.id,
        merchant: "Tim Hortons",
        reason: "Coffee for client meeting",
        currency: "CAD",
        total: "11.30",
        homeAmount: "11.30",
        purchaseDate: new Date("2031-06-01T00:00:00.000Z"),
        jurisdiction: "ON",
        taxes: {
          create: [{ type: TaxType.HST, amount: "1.30", homeAmount: "1.30", reclaimable: true }],
        },
      },
    });

    const rows = await loadExportRows([report.id]);

    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.reportId).toBe(report.id);
    expect(row.reportName).toBe(report.name);
    expect(row.merchant).toBe("Tim Hortons");
    expect(row.glCode).toBe("6200");
    expect(row.cadAmount).toBe(11.3);
    expect(row.taxCad).toBe(1.3);
    expect(row.reclaimableCad).toBe(1.3);
    expect(row.entityCode).toBe(entity.code);
    expect(row.owner).toBe(owner.displayName);
    expect(row.department).toBeNull();
    expect(row.jurisdiction).toBe("ON");
    expect(row.currency).toBe("CAD");
    expect(row.amount).toBe(11.3);
    expect(row.reportTotalCad).toBe(11.3);
    expect(row.exportedAt).toBeNull();
    expect(row.billNo).toBeNull();
    expect(row.date.toISOString().slice(0, 10)).toBe("2031-06-01");
    expect(row.reason).toBe("Coffee for client meeting");

    void receipt;
  });

  it("excludes reports that are not APPROVED", async () => {
    const owner = await mkUser("draft-owner");
    const draftReport = await db.expenseReport.create({
      data: { name: `Draft Report ${Math.random()}`, ownerId: owner.id, status: ReportStatus.DRAFT },
    });
    const defaultEnt = await defaultEntityId();
    await db.receipt.create({
      data: {
        imagePath: "/nonexistent.jpg",
        source: ReceiptSource.WEB,
        ownerId: owner.id,
        entityId: defaultEnt,
        reportId: draftReport.id,
        merchant: "Should not appear",
        total: "5.00",
      },
    });

    const rows = await loadExportRows([draftReport.id]);
    expect(rows).toHaveLength(0);
  });

  it("returns an empty array for an empty reportIds list", async () => {
    const rows = await loadExportRows([]);
    expect(rows).toEqual([]);
  });
});
