import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";
import { genericCsvAdapter } from "@/lib/export/adapters/generic-csv";
import { resolveAdapter } from "@/lib/export/registry";
import { getSettings } from "@/lib/settings";
import { defaultEntityId } from "@/lib/dimensions";

// Task 6: db-backed coverage of genericCsvAdapter.build() - the pure builder (buildGenericCsv)
// is covered exhaustively in tests/unit/generic-csv-adapter.test.ts; this file only checks the
// db-touching parts build() adds on top: loadExportRows wiring and the exportedAt stamp. Kept
// deliberately small/cheap (one report, one receipt) - full dispatch-route validation
// (already-exported/self-dealing rejection) is out of scope for this task, see the code
// comment above build() in src/lib/export/adapters/generic-csv.ts.
const db = new PrismaClient();
afterAll(async () => {
  await db.$disconnect();
});

async function mkUser(tag: string) {
  return db.user.create({
    data: { email: `generic-csv-${tag}-${Date.now()}-${Math.random()}@rows.test`, displayName: tag, role: Role.EMPLOYEE },
  });
}

describe("genericCsvAdapter registration", () => {
  it("resolves to the same instance under quickbooks/xero/netsuite/custom-csv", () => {
    for (const id of ["quickbooks", "xero", "netsuite", "custom-csv"] as const) {
      expect(resolveAdapter(id)).toBe(genericCsvAdapter);
    }
  });
});

describe("genericCsvAdapter.build", () => {
  it("builds a CSV from the report's receipts and stamps exportedAt", async () => {
    const owner = await mkUser("owner");
    const report = await db.expenseReport.create({
      data: {
        name: `Generic CSV Report ${Math.random()}`,
        ownerId: owner.id,
        status: ReportStatus.APPROVED,
        decidedAt: new Date("2031-07-01T00:00:00.000Z"),
      },
    });
    await db.receipt.create({
      data: {
        imagePath: "/nonexistent.jpg",
        source: ReceiptSource.WEB,
        ownerId: owner.id,
        entityId: await defaultEntityId(),
        reportId: report.id,
        merchant: "Generic Merchant",
        reason: "generic-csv-reason",
        currency: "CAD",
        total: "42.00",
        homeAmount: "42.00",
        purchaseDate: new Date("2031-07-01T00:00:00.000Z"),
      },
    });

    const config = {
      columns: [
        { field: "merchant", header: "Vendor" },
        { field: "cadAmount", header: "Amount" },
      ],
      grouping: "per-receipt",
      dateFormat: "iso",
      decimalPlaces: 2,
      delimiter: ",",
      includeHeader: true,
      filenameTemplate: "generic-{YYYYMMDD}.csv",
    };

    const result = await genericCsvAdapter.build([report.id], {
      settings: await getSettings(),
      config,
      actorId: owner.id,
      reexport: false,
    });

    expect(result.mimeType).toBe("text/csv");
    expect(result.filename).toMatch(/^generic-\d{8}\.csv$/);
    // buildGenericCsv prepends a UTF-8 BOM (same convention as src/lib/csv.ts) so Excel opens
    // the file with the right encoding.
    expect(result.content).toBe("﻿Vendor,Amount\r\nGeneric Merchant,42.00\r\n");

    const refreshed = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();
    expect(refreshed.sageBillNo).toBeNull(); // generic adapter never assigns a BILL_NO
  });

  it("is idempotent: re-building an already-exported report doesn't clobber its exportedAt", async () => {
    const owner = await mkUser("owner-reexport");
    const report = await db.expenseReport.create({
      data: {
        name: `Generic CSV Reexport ${Math.random()}`,
        ownerId: owner.id,
        status: ReportStatus.APPROVED,
        decidedAt: new Date("2031-07-02T00:00:00.000Z"),
        exportedAt: new Date("2031-07-02T01:00:00.000Z"),
      },
    });
    await db.receipt.create({
      data: {
        imagePath: "/nonexistent.jpg",
        source: ReceiptSource.WEB,
        ownerId: owner.id,
        entityId: await defaultEntityId(),
        reportId: report.id,
        merchant: "Reexport Merchant",
        currency: "CAD",
        total: "5.00",
        homeAmount: "5.00",
      },
    });

    const config = {
      columns: [{ field: "merchant", header: "Vendor" }],
      grouping: "per-receipt",
      dateFormat: "iso",
      decimalPlaces: 2,
      delimiter: ",",
      includeHeader: false,
      filenameTemplate: "generic-{YYYYMMDD}.csv",
    };

    await genericCsvAdapter.build([report.id], {
      settings: await getSettings(),
      config,
      actorId: owner.id,
      reexport: false,
    });

    const refreshed = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt?.toISOString()).toBe("2031-07-02T01:00:00.000Z");
  });
});
