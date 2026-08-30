import { describe, it, expect, afterAll, beforeEach } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, Role, TaxType } from "@prisma/client";
import { sageIntacctAdapter } from "@/lib/export/adapters/sage-intacct";
import { buildSageExport } from "@/lib/sage";
import { resolveAdapter } from "@/lib/export/registry";
import { defaultEntityId } from "@/lib/dimensions";
import { getSettings, setSetting, mergeExportConfigTarget } from "@/lib/settings";

// Spec E Task 5: the load-bearing guard that SageIntacctAdapter's build() produces BYTE-
// IDENTICAL CSV content to the pre-existing buildSageExport (tests/db/sage.test.ts covers
// buildSageExport's own behavior directly and is left untouched — this file only guards the
// adapter *wrapper*, not the underlying Sage logic, which is unchanged).
//
// buildSageExport can't be called twice on the SAME report ids to directly diff two outputs -
// the second call would hit its own "already exported" guard. Instead: call the adapter once
// (which internally calls buildSageExport and stamps/assigns BILL_NO), then call
// buildSageExport again with { reexport: true } on the SAME now-exported reports - a reexport
// re-renders from the identical persisted state (same stored sageBillNo, same everything) and
// must produce the exact same bytes. Comparing the adapter's first-call output to that
// reexport's output is therefore a true "same inputs, same output" check of the wrapper.
const db = new PrismaClient();
afterAll(async () => {
  await db.$disconnect();
});

beforeEach(async () => {
  // homeCurrency is included: this is a byte-identical golden guard, so it must pin every input
  // that feeds the CSV. With homeCurrency now a real setting, a leak from another db-suite file
  // (which runs in the same worker) would flip BASECURR/CURRENCY off CAD and break the byte match.
  await db.appSetting.deleteMany({
    where: { key: { in: ["exportConfig", "activeExportTarget", "homeCurrency"] } },
  });
});

async function setSageConfig(actorId: string, patch: Record<string, string>) {
  const current = await getSettings();
  await setSetting(actorId, "exportConfig", mergeExportConfigTarget(current, "sage-intacct", patch));
}

function uniqueCode(prefix: string): string {
  return `${prefix}${Math.floor(Math.random() * 1_000_000)}`;
}

async function mkUser(tag: string, role: Role = Role.EMPLOYEE, departmentId?: string | null) {
  return db.user.create({
    data: {
      email: `sage-adapter-${tag}-${Date.now()}-${Math.random()}@sage.test`,
      displayName: tag,
      role,
      departmentId: departmentId ?? null,
    },
  });
}

async function mkCategory(tag: string, glCode: string | null) {
  return db.category.create({
    data: { name: `sage-adapter-cat-${tag}-${Date.now()}-${Math.random()}`, description: tag, glCode },
  });
}

async function mkEntity(tag: string) {
  return db.entity.create({
    data: { name: `sage-adapter-entity-${tag}-${Date.now()}-${Math.random()}`, code: uniqueCode("SAE"), active: true },
  });
}

async function mkDepartment(tag: string) {
  return db.department.create({
    data: { code: uniqueCode("SAD"), name: `sage-adapter-dept-${tag}-${Date.now()}-${Math.random()}` },
  });
}

describe("sageIntacctAdapter registration", () => {
  it("is resolvable from the registry under 'sage-intacct'", () => {
    expect(resolveAdapter("sage-intacct")).toBe(sageIntacctAdapter);
    expect(resolveAdapter("sage-intacct").id).toBe("sage-intacct");
  });
});

describe("sageIntacctAdapter.build: byte-identical to buildSageExport", () => {
  it("a representative fixture (dimensions + a taxed line + an exempt line) round-trips byte-for-byte through a buildSageExport reexport of the same reports", async () => {
    const admin = await mkUser("golden-admin", Role.ADMIN);
    await setSageConfig(admin.id, { taxDetailTaxable: "GST Taxable Purchase" });

    const category = await mkCategory("golden", "6000");
    const entity = await mkEntity("golden");
    const dept = await mkDepartment("golden");

    const report1 = await db.expenseReport.create({
      data: {
        name: `Golden Trip 1 ${Math.random()}`,
        ownerId: (await mkUser("golden-owner-1", Role.EMPLOYEE, dept.id)).id,
        status: ReportStatus.APPROVED,
        decidedAt: new Date("2031-09-01T00:00:00.000Z"),
      },
    });
    await db.receipt.create({
      data: {
        imagePath: "/nonexistent.jpg",
        source: ReceiptSource.WEB,
        ownerId: report1.ownerId,
        entityId: entity.id,
        reportId: report1.id,
        categoryId: category.id,
        merchant: "Golden Taxed Merchant",
        reason: "golden-taxed-reason",
        currency: "CAD",
        total: "104.74",
        homeAmount: "104.74",
        taxes: { create: [{ type: TaxType.GST, amount: "4.99", homeAmount: "4.99", reclaimable: true }] },
      },
    });

    const report2 = await db.expenseReport.create({
      data: {
        name: `Golden Trip 2 ${Math.random()}`,
        ownerId: (await mkUser("golden-owner-2")).id,
        status: ReportStatus.APPROVED,
        decidedAt: new Date("2031-09-02T00:00:00.000Z"),
      },
    });
    await db.receipt.create({
      data: {
        imagePath: "/nonexistent.jpg",
        source: ReceiptSource.WEB,
        ownerId: report2.ownerId,
        entityId: entity.id,
        reportId: report2.id,
        categoryId: category.id,
        merchant: "Golden Exempt Merchant",
        reason: "golden-exempt-reason",
        currency: "CAD",
        total: "30.00",
        homeAmount: "30.00",
      },
    });

    const reportIds = [report1.id, report2.id];

    // First (and only) call to buildSageExport for these ids goes through the adapter.
    const result = await sageIntacctAdapter.build(reportIds, {
      settings: await getSettings(),
      config: undefined,
      actorId: admin.id,
      reexport: false,
    });
    expect(result.mimeType).toBe("text/csv");
    expect(result.filename).toMatch(/^sage-intacct-\d{8}\.csv$/);

    // Independently re-derive the SAME bytes straight from buildSageExport, re-exporting the
    // now-already-exported reports - reexport re-renders from the identical persisted state
    // (same stored sageBillNo/dimensions/amounts), so this must be byte-identical to the
    // adapter's own (first) output.
    const { csv: reexportCsv } = await buildSageExport(reportIds, { reexport: true });

    expect(result.content).toBe(reexportCsv);

    // Sanity-check the content actually reflects both fixture lines (dimensions + tax), so
    // this guard isn't vacuously comparing two empty/degenerate strings.
    const withoutBom = result.content.startsWith("﻿") ? result.content.slice(1) : result.content;
    const lines = withoutBom.trim().split("\r\n");
    expect(lines).toHaveLength(3); // header + 2 receipt lines
    const taxedLine = lines.find((l) => l.includes("golden-taxed-reason"))!;
    const exemptLine = lines.find((l) => l.includes("golden-exempt-reason"))!;
    expect(taxedLine).toBeDefined();
    expect(exemptLine).toBeDefined();
    expect(taxedLine).toContain(entity.code);
    expect(taxedLine).toContain(dept.code);
    expect(taxedLine).toContain("GST Taxable Purchase");
    expect(exemptLine).toContain("GST Exempt Purchase");
  });

  it("a plain single-report fixture (no tax, no custom config) also round-trips byte-for-byte", async () => {
    const category = await mkCategory("golden-plain", "6100");
    const owner = await mkUser("golden-plain-owner");
    const actor = await mkUser("golden-plain-actor", Role.FINANCE);
    const report = await db.expenseReport.create({
      data: {
        name: `Golden Plain Trip ${Math.random()}`,
        ownerId: owner.id,
        status: ReportStatus.APPROVED,
        decidedAt: new Date("2031-09-03T00:00:00.000Z"),
      },
    });
    await db.receipt.create({
      data: {
        imagePath: "/nonexistent.jpg",
        source: ReceiptSource.WEB,
        ownerId: owner.id,
        entityId: await defaultEntityId(),
        reportId: report.id,
        categoryId: category.id,
        merchant: "Golden Plain Merchant",
        reason: "golden-plain-reason",
        currency: "CAD",
        total: "12.34",
      },
    });

    const result = await sageIntacctAdapter.build([report.id], {
      settings: await getSettings(),
      config: undefined,
      actorId: actor.id,
      reexport: false,
    });
    const { csv: reexportCsv } = await buildSageExport([report.id], { reexport: true });
    expect(result.content).toBe(reexportCsv);
  });
});
