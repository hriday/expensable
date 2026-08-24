import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";
import { genericCsvAdapter } from "@/lib/export/adapters/generic-csv";
import { resolveAdapter } from "@/lib/export/registry";
import { getSettings } from "@/lib/settings";
import { defaultEntityId } from "@/lib/dimensions";

// Task 6: db-backed coverage of genericCsvAdapter.build() - the pure builder (buildGenericCsv)
// is covered exhaustively in tests/unit/generic-csv-adapter.test.ts; this file only checks the
// db-touching parts build() adds on top: loadExportRows wiring, the exportedAt stamp, the audit
// row, and (final-fix parity with Sage) the self-dealing / already-exported SoD guards.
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
  it("builds a CSV from the report's receipts, stamps exportedAt, and writes a report.export audit row", async () => {
    const owner = await mkUser("owner");
    const actor = await mkUser("finance-actor");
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
      actorId: actor.id,
      reexport: false,
      targetId: "custom-csv",
    });

    expect(result.mimeType).toBe("text/csv");
    expect(result.filename).toMatch(/^generic-\d{8}\.csv$/);
    // buildGenericCsv prepends a UTF-8 BOM (same convention as src/lib/csv.ts) so Excel opens
    // the file with the right encoding.
    expect(result.content).toBe("﻿Vendor,Amount\r\nGeneric Merchant,42.00\r\n");

    const refreshed = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();
    expect(refreshed.sageBillNo).toBeNull(); // generic adapter never assigns a BILL_NO

    // Fix 1 (audit parity with Sage): exactly one report.export audit row for this report,
    // attributed to the acting actor, recording the active target id.
    const audits = await db.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.export" },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(actor.id);
    expect(audits[0].detail).toMatchObject({ reportName: report.name, target: "custom-csv" });
  });

  it("SoD: a FINANCE user cannot generic-export their OWN report (parity with Sage), nothing stamped", async () => {
    const owner = await mkUser("self-owner");
    const report = await db.expenseReport.create({
      data: {
        name: `Generic Self Export ${Math.random()}`,
        ownerId: owner.id,
        status: ReportStatus.APPROVED,
        decidedAt: new Date("2031-07-05T00:00:00.000Z"),
      },
    });
    await db.receipt.create({
      data: {
        imagePath: "/nonexistent.jpg",
        source: ReceiptSource.WEB,
        ownerId: owner.id,
        entityId: await defaultEntityId(),
        reportId: report.id,
        merchant: "Self Merchant",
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

    await expect(
      genericCsvAdapter.build([report.id], {
        settings: await getSettings(),
        config,
        actorId: owner.id, // the actor OWNS the report
        reexport: false,
        targetId: "custom-csv",
      })
    ).rejects.toThrow(/cannot export your own report/);

    const refreshed = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).toBeNull(); // rolled back — nothing stamped
  });

  it("SoD: an already-exported report is NOT re-exported without reexport (parity with Sage)", async () => {
    const owner = await mkUser("already-owner");
    const actor = await mkUser("already-actor");
    const report = await db.expenseReport.create({
      data: {
        name: `Generic Already Exported ${Math.random()}`,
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

    // reexport:false → rejected, exportedAt untouched.
    await expect(
      genericCsvAdapter.build([report.id], {
        settings: await getSettings(),
        config,
        actorId: actor.id,
        reexport: false,
        targetId: "custom-csv",
      })
    ).rejects.toThrow(/already exported/);
    let refreshed = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt?.toISOString()).toBe("2031-07-02T01:00:00.000Z");

    // reexport:true → succeeds without clobbering exportedAt, and audits report.reexport.
    await genericCsvAdapter.build([report.id], {
      settings: await getSettings(),
      config,
      actorId: actor.id,
      reexport: true,
      targetId: "custom-csv",
    });
    refreshed = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt?.toISOString()).toBe("2031-07-02T01:00:00.000Z");
    const reexportAudits = await db.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.reexport" },
    });
    expect(reexportAudits).toHaveLength(1);
    expect(reexportAudits[0].actorId).toBe(actor.id);
  });
});
