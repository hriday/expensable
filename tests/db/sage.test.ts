import { describe, it, expect, afterAll, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient, ReceiptSource, ReportStatus, Role, TaxType } from "@prisma/client";
import { buildSageExport } from "@/lib/sage";
import { defaultEntityId } from "@/lib/dimensions";
import { getSettings, setSetting, mergeExportConfigTarget, getExportConfigField } from "@/lib/settings";

// Plan 20 (i): finance (non-admin) can set the BILL_NO template via /api/finance/rules -
// same module-boundary mock convention as tests/db/finance-api.test.ts /
// tests/db/finance-sage-list.test.ts.
vi.mock("@/auth", () => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

import { auth } from "@/auth";
import { POST as financeRulesPOST } from "@/app/api/finance/rules/route";
import { POST as adminSettingsPOST } from "@/app/api/admin/settings/route";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();
afterAll(async () => {
  // Don't leak a custom billNoTemplate (set by a later test in this file) into other db-suite
  // files that read exportConfig regardless of run order (e.g. sage-adapter.test.ts).
  await db.appSetting.deleteMany({ where: { key: { in: ["exportConfig", "activeExportTarget"] } } });
  await db.$disconnect();
});

// Plan 18/20, updated for Spec E Task 3: the taxable/exempt tax-detail names and the BILL_NO
// template used to be their own global AppSetting rows (sageTaxDetailTaxable/
// sageTaxDetailExempt/sageBillNoTemplate); they now live folded into the single `exportConfig`
// row under the "sage-intacct" target id (see src/lib/sage.ts, getExportConfigField). Still not
// scoped per test, so still reset before every test - now by deleting exportConfig (and
// activeExportTarget, for the same reason) wholesale rather than three separate keys.
beforeEach(async () => {
  // homeCurrency included: the CSV assertions below pin BASECURR/CURRENCY to CAD, and homeCurrency
  // is a shared AppSetting another db-suite file (config-io-*) may have left non-default. Delete it
  // so buildSageExport defaults to CAD regardless of run order. (The "home currency" describe sets
  // its own EUR and cleans up in a finally.)
  await db.appSetting.deleteMany({ where: { key: { in: ["exportConfig", "activeExportTarget", "homeCurrency"] } } });
});

// Spec E Task 3: writes {billNoTemplate, taxDetailTaxable, taxDetailExempt, locationId,
// deptId} fields into exportConfig["sage-intacct"], merging with whatever's already there -
// the direct replacement for this file's old setSetting(admin.id, "sageBillNoTemplate", ...) /
// "sageTaxDetailTaxable" / "sageTaxDetailExempt" calls, which no longer exist as standalone
// setting keys.
async function setSageConfig(actorId: string, patch: Record<string, string>) {
  const current = await getSettings();
  await setSetting(actorId, "exportConfig", mergeExportConfigTarget(current, "sage-intacct", patch));
}

// The exact, complete first line of
// `artifacts/Sage Intacct AP Expense Import FIle 20260709 DCB 1.csv` (BOM stripped) - kept
// here as an independent literal (not imported from src/lib/sage.ts) so this test actually
// checks the implementation's header against the sample file's truth, not against itself.
const HEADER_COLS = [
  "DONOTIMPORT", "BATCH_TITLE", "BILL_NO", "PO_NO", "VENDOR_ID", "PAYTO", "RETURNTO",
  "POSTING_DATE", "CREATED_DATE", "DUE_DATE", "TOTAL_DUE", "TOTAL_PAID", "PAID_DATE",
  "TERM_NAME", "DESCRIPTION", "BASECURR", "CURRENCY", "EXCH_RATE_DATE", "EXCH_RATE_TYPE_ID",
  "EXCHANGE_RATE", "LINE_NO", "MEMO", "ACCT_NO", "ACCT_LABEL", "LOCATION_ID", "DEPT_ID",
  "AMOUNT", "ALLOCATION_ID", "APBILLITEM_APACCOUNT", "ACTION", "SUPDOCID", "BILLABLE",
  "BILLED", "NAMEOFACQUIREDASSET", "SELECTEDASSETMODE", "ASSETQUANTITY",
  "INCLUDETAXINASSETCOST", "CLASSIFICATIONID", "AMORTIZATIONTEMPLATEID",
  "AMORTIZATIONSTARTDATE", "AMORTIZATIONENDDATE", "INVOICE_TYPE", "INVOICE_MODE",
  "TAXSOLUTIONID", "INCLUSIVETAX", "PARTIALEXEMPT", "TOTALTRXAMOUNT", "PAYMENTTAXCAPTURE",
  "TEST_FIELD", "APBILLITEM_CUSTOMERID", "APBILLITEM_VENDORID", "APBILLITEM_ITEMID",
  "APBILLITEM_CLASSID", "TAX_LINE_NO", "TAX_AMOUNT", "TAX_DETAILID",
];
const HEADER_LINE = HEADER_COLS.join(",");

// Plan 18: every exported line now carries a tax trio - default it to the "no tax at all"
// shape (TAX_LINE_NO "1", TAX_AMOUNT "0.00", the exempt default name) so every EXISTING call
// site below (none of which pass TAX_* fields - none of this file's fixtures had tax rows
// before Plan 18) automatically gets the right expectation with no per-test edits. A test
// that needs different tax values passes them explicitly, overriding these defaults.
const NO_TAX_DEFAULTS = { TAX_LINE_NO: "1", TAX_AMOUNT: "0.00", TAX_DETAILID: "GST Exempt Purchase" };

function expectedRow(fields: Record<string, string>): string {
  const withDefaults: Record<string, string> = { ...NO_TAX_DEFAULTS, ...fields };
  return HEADER_COLS.map((c) => withDefaults[c] ?? "").join(",");
}

function uniqueCode(prefix: string): string {
  return `${prefix}${Math.floor(Math.random() * 1_000_000)}`;
}

async function mkUser(tag: string, role: Role = Role.EMPLOYEE, departmentId?: string | null) {
  return db.user.create({
    data: {
      email: `sage-${tag}-${Date.now()}-${Math.random()}@sage.test`,
      displayName: tag,
      role,
      departmentId: departmentId ?? null,
    },
  });
}

async function mkCategory(tag: string, glCode: string | null) {
  return db.category.create({
    data: { name: `sage-cat-${tag}-${Date.now()}-${Math.random()}`, description: tag, glCode },
  });
}

async function mkEntity(tag: string, active = true) {
  return db.entity.create({
    data: { name: `sage-entity-${tag}-${Date.now()}-${Math.random()}`, code: uniqueCode("SE"), active },
  });
}

async function mkDepartment(tag: string) {
  return db.department.create({
    data: { code: uniqueCode("SD"), name: `sage-dept-${tag}-${Date.now()}-${Math.random()}` },
  });
}

async function defaultEntityCode(): Promise<string> {
  const id = await defaultEntityId();
  const entity = await db.entity.findUniqueOrThrow({ where: { id } });
  return entity.code;
}

async function mkApprovedReport(opts: {
  ownerName: string;
  reportName: string;
  decidedAt: Date;
  status?: ReportStatus;
  exportedAt?: Date | null;
  ownerDepartmentId?: string | null;
  receipts: Array<{
    merchant: string;
    reason: string;
    total?: string;
    homeAmount?: string;
    categoryId: string | null;
    entityId?: string;
    currency?: string;
    // Plan 18: tax rows, so fixtures can exercise the TAX_LINE_NO/TAX_AMOUNT/TAX_DETAILID
    // trio and the net AMOUNT. homeAmount defaults to `amount` when omitted, same convention
    // as everywhere else this codebase treats a CAD tax row (see taxCadAmount in finance.ts).
    taxes?: Array<{ type: TaxType; amount: string; homeAmount?: string; reclaimable?: boolean; inferred?: boolean }>;
  }>;
}) {
  const owner = await mkUser(opts.ownerName, Role.EMPLOYEE, opts.ownerDepartmentId ?? null);
  const report = await db.expenseReport.create({
    data: {
      name: opts.reportName,
      ownerId: owner.id,
      status: opts.status ?? ReportStatus.APPROVED,
      decidedAt: opts.decidedAt,
      exportedAt: opts.exportedAt ?? null,
    },
  });
  const defaultEnt = await defaultEntityId();
  for (const r of opts.receipts) {
    await db.receipt.create({
      data: {
        imagePath: "/nonexistent.jpg",
        source: ReceiptSource.WEB,
        ownerId: owner.id,
        entityId: r.entityId ?? defaultEnt,
        reportId: report.id,
        categoryId: r.categoryId,
        merchant: r.merchant,
        reason: r.reason,
        currency: r.currency ?? "CAD",
        total: r.total ?? null,
        homeAmount: r.homeAmount ?? null,
        taxes: r.taxes
          ? {
              create: r.taxes.map((t) => ({
                type: t.type,
                amount: t.amount,
                homeAmount: t.homeAmount ?? t.amount,
                reclaimable: t.reclaimable ?? false,
                inferred: t.inferred ?? false,
              })),
            }
          : undefined,
      },
    });
  }
  return { owner, report };
}

describe("buildSageExport", () => {
  it("matches a hand-built CSV for a 2-report fixture (header + rows, BOM, audits) — LOCATION_ID from the default entity, DEPT_ID empty (no department)", async () => {
    const category = await mkCategory("happy", "6000");
    const locationId = await defaultEntityCode();
    const { owner: owner1, report: report1 } = await mkApprovedReport({
      ownerName: "Alice Owner",
      reportName: `Trip A ${Math.random()}`,
      decidedAt: new Date("2031-04-15T00:00:00.000Z"),
      receipts: [{ merchant: "Air Canada", reason: "Flight to client site", total: "250.00", categoryId: category.id }],
    });
    const { owner: owner2, report: report2 } = await mkApprovedReport({
      ownerName: "Bob Owner",
      reportName: `Trip B ${Math.random()}`,
      decidedAt: new Date("2031-04-20T00:00:00.000Z"),
      receipts: [{ merchant: "Hotel Inc", reason: "Hotel stay", homeAmount: "300.00", categoryId: category.id }],
    });

    const { csv, reports } = await buildSageExport([report1.id, report2.id]);

    const bytes = Buffer.from(csv, "utf-8");
    expect([bytes[0], bytes[1], bytes[2]]).toEqual([0xef, 0xbb, 0xbf]);

    const withoutBom = csv.startsWith("﻿") ? csv.slice(1) : csv;
    const lines = withoutBom.trim().split("\r\n");
    expect(lines[0]).toBe(HEADER_LINE);

    // Plan 20: BILL_NO is now an assigned YYYYMMDD-NNN-EXP sequence, not derived from the
    // report id - read back the actual assigned values (format/sequencing is covered by its
    // own dedicated describe block below) and use them here for a self-consistent full-line
    // comparison.
    const billNo1 = reports.find((r) => r.id === report1.id)!.sageBillNo!;
    const billNo2 = reports.find((r) => r.id === report2.id)!.sageBillNo!;
    expect(billNo1).toMatch(/^\d{8}-\d{3}-EXP$/);
    expect(billNo2).toMatch(/^\d{8}-\d{3}-EXP$/);
    expect(billNo1).not.toBe(billNo2);

    const row1 = expectedRow({
      BATCH_TITLE: `Expenses ${report1.name} 2031-04-15`,
      BILL_NO: billNo1,
      VENDOR_ID: owner1.displayName,
      PAYTO: owner1.displayName,
      POSTING_DATE: "04/15/2031",
      CREATED_DATE: "04/15/2031",
      DESCRIPTION: report1.name,
      BASECURR: "CAD",
      CURRENCY: "CAD",
      LINE_NO: "1",
      MEMO: "Flight to client site",
      ACCT_NO: "6000",
      ACCT_LABEL: category.name,
      LOCATION_ID: locationId,
      DEPT_ID: "",
      AMOUNT: "250.00",
    });
    const row2 = expectedRow({
      BATCH_TITLE: `Expenses ${report2.name} 2031-04-20`,
      BILL_NO: billNo2,
      VENDOR_ID: owner2.displayName,
      PAYTO: owner2.displayName,
      POSTING_DATE: "04/20/2031",
      CREATED_DATE: "04/20/2031",
      DESCRIPTION: report2.name,
      BASECURR: "CAD",
      CURRENCY: "CAD",
      LINE_NO: "1",
      MEMO: "Hotel stay",
      ACCT_NO: "6000",
      ACCT_LABEL: category.name,
      LOCATION_ID: locationId,
      DEPT_ID: "",
      AMOUNT: "300.00",
    });
    expect(lines).toEqual([HEADER_LINE, row1, row2]);

    // stamped in the same transaction as the build
    expect(reports.every((r) => r.exportedAt !== null)).toBe(true);
    const dbReport1 = await db.expenseReport.findUniqueOrThrow({ where: { id: report1.id } });
    expect(dbReport1.exportedAt).not.toBeNull();

    const log1 = await db.auditLog.findFirst({ where: { targetId: report1.id, action: "report.sage_export" } });
    const log2 = await db.auditLog.findFirst({ where: { targetId: report2.id, action: "report.sage_export" } });
    expect(log1).not.toBeNull();
    expect(log2).not.toBeNull();
  });

  it("a report with receipts on two different entities exports two distinct LOCATION_ID lines", async () => {
    const category = await mkCategory("twoentity", "6100");
    const entityA = await mkEntity("two-a");
    const entityB = await mkEntity("two-b");
    const { report } = await mkApprovedReport({
      ownerName: "Two Entity Owner",
      reportName: `Two Entity Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-10T00:00:00.000Z"),
      receipts: [
        { merchant: "Merchant A", reason: "x", total: "10.00", categoryId: category.id, entityId: entityA.id },
        { merchant: "Merchant B", reason: "y", total: "20.00", categoryId: category.id, entityId: entityB.id },
      ],
    });

    const { csv } = await buildSageExport([report.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    const locIdx = HEADER_COLS.indexOf("LOCATION_ID");
    expect(lines).toHaveLength(3); // header + 2 rows
    const locationIds = [lines[1].split(",")[locIdx], lines[2].split(",")[locIdx]];
    expect(locationIds).toEqual(expect.arrayContaining([entityA.code, entityB.code]));
    expect(locationIds[0]).not.toBe(locationIds[1]);
  });

  it("DEPT_ID is filled from the owner's department code when assigned, and empty when not", async () => {
    const category = await mkCategory("deptcheck", "6200");
    const dept = await mkDepartment("deptcheck");

    const { report: reportWithDept } = await mkApprovedReport({
      ownerName: "Dept Owner",
      reportName: `Dept Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-11T00:00:00.000Z"),
      ownerDepartmentId: dept.id,
      receipts: [{ merchant: "Merchant Dept", reason: "x", total: "5.00", categoryId: category.id }],
    });
    const { report: reportNoDept } = await mkApprovedReport({
      ownerName: "No Dept Owner",
      reportName: `No Dept Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-12T00:00:00.000Z"),
      receipts: [{ merchant: "Merchant No Dept", reason: "x", total: "6.00", categoryId: category.id }],
    });

    const { csv } = await buildSageExport([reportWithDept.id, reportNoDept.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    const deptIdx = HEADER_COLS.indexOf("DEPT_ID");
    // Merchant doesn't appear in any Sage column — disambiguate rows by their (unique)
    // report name, which lands in DESCRIPTION.
    const rowWithDept = lines.find((l) => l.includes(reportWithDept.name))!;
    const rowNoDept = lines.find((l) => l.includes(reportNoDept.name))!;
    expect(rowWithDept).toBeDefined();
    expect(rowNoDept).toBeDefined();
    expect(rowWithDept.split(",")[deptIdx]).toBe(dept.code);
    expect(rowNoDept.split(",")[deptIdx]).toBe("");
  });

  it("an inactive entity blocks export, naming the entity, without touching exportedAt", async () => {
    const category = await mkCategory("inactiveent", "6300");
    const inactive = await mkEntity("blocker", false);
    const { report } = await mkApprovedReport({
      ownerName: "Inactive Entity Owner",
      reportName: `Inactive Entity Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-13T00:00:00.000Z"),
      receipts: [{ merchant: "Merchant Blocked", reason: "x", total: "7.00", categoryId: category.id, entityId: inactive.id }],
    });

    await expect(buildSageExport([report.id])).rejects.toThrow(/inactive entity/);
    await expect(buildSageExport([report.id])).rejects.toThrow(new RegExp(inactive.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    const dbReport = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(dbReport.exportedAt).toBeNull();
  });

  it("rejects a non-approved report with /not approved/", async () => {
    const category = await mkCategory("notapproved", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Carol",
      reportName: "Draft Trip",
      decidedAt: new Date(),
      status: ReportStatus.SUBMITTED,
      receipts: [{ merchant: "Some Merchant", reason: "x", total: "10.00", categoryId: category.id }],
    });
    await expect(buildSageExport([report.id])).rejects.toThrow(/not approved/);
  });

  it("rejects an unknown report id with /not approved/", async () => {
    await expect(buildSageExport(["does-not-exist"])).rejects.toThrow(/not approved/);
  });

  // M3 (Plan 23 batch 5): the report's own owner must never be able to export (and, via
  // setReportPaid, pay) their own disbursement, even if they legitimately hold FINANCE and
  // the report was legitimately approved. Checked before the already-exported guard.
  it("rejects opts.actorId exporting their own report with /cannot export your own report/", async () => {
    const category = await mkCategory("selfexport", "6000");
    const { owner, report } = await mkApprovedReport({
      ownerName: "SelfExporter",
      reportName: "Self Export Trip",
      decidedAt: new Date("2031-05-01"),
      receipts: [{ merchant: "Merchant Y", reason: "x", total: "10.00", categoryId: category.id }],
    });

    await expect(buildSageExport([report.id], { actorId: owner.id })).rejects.toThrow(
      /cannot export your own report/
    );

    const dbReport = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(dbReport.exportedAt).toBeNull();
  });

  it("still exports fine when opts.actorId is a different (non-owner) user", async () => {
    const category = await mkCategory("otherexport", "6000");
    const finance = await mkUser("otherExportFinance", Role.FINANCE);
    const { report } = await mkApprovedReport({
      ownerName: "OtherExportOwner",
      reportName: "Other Export Trip",
      decidedAt: new Date("2031-05-01"),
      receipts: [{ merchant: "Merchant Z", reason: "x", total: "10.00", categoryId: category.id }],
    });

    const { csv } = await buildSageExport([report.id], { actorId: finance.id });
    expect(csv).toContain("Other Export Trip");
  });

  it("rejects an already-exported report with /already exported/ (restamp guard)", async () => {
    const category = await mkCategory("restamp", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Dave",
      reportName: "Already Exported Trip",
      decidedAt: new Date("2031-05-01"),
      receipts: [{ merchant: "Merchant X", reason: "x", total: "10.00", categoryId: category.id }],
    });

    // first export succeeds and stamps
    await buildSageExport([report.id]);
    // second export (no reexport flag) on the now-stamped report is rejected
    await expect(buildSageExport([report.id])).rejects.toThrow(/already exported/);
  });

  it("rejects receipts whose category lacks a glCode, listing category + merchant offenders", async () => {
    const uncoded = await mkCategory("uncoded", null);
    const { report } = await mkApprovedReport({
      ownerName: "Erin",
      reportName: "Uncoded Trip",
      decidedAt: new Date(),
      receipts: [{ merchant: "Missing Code Cafe", reason: "x", total: "10.00", categoryId: uncoded.id }],
    });
    await expect(buildSageExport([report.id])).rejects.toThrow(/missing sage code/);
    await expect(buildSageExport([report.id])).rejects.toThrow(/Missing Code Cafe/);
  });

  it("under concurrent export, exactly one call succeeds and the report is stamped/audited once", async () => {
    const category = await mkCategory("racecondition", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Heidi",
      reportName: "Race Trip",
      decidedAt: new Date("2031-07-01"),
      receipts: [{ merchant: "Merchant Race", reason: "x", total: "99.00", categoryId: category.id }],
    });

    const results = await Promise.allSettled([buildSageExport([report.id]), buildSageExport([report.id])]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason.message).toMatch(/already exported/);

    const final = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(final.exportedAt).not.toBeNull();

    const audits = await db.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.sage_export" },
    });
    expect(audits).toHaveLength(1);
  });

  it("reexport re-downloads an already-exported report WITHOUT restamping, auditing report.sage_reexport, and keeps the SAME sageBillNo (Plan 20 (c))", async () => {
    const category = await mkCategory("reexport", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Grace",
      reportName: "Reexport Trip",
      decidedAt: new Date("2031-06-01"),
      receipts: [{ merchant: "Merchant Z", reason: "x", total: "42.00", categoryId: category.id }],
    });

    const first = await buildSageExport([report.id]);
    const stampedAt = first.reports[0].exportedAt;
    expect(stampedAt).not.toBeNull();
    const billNo = first.reports[0].sageBillNo;
    expect(billNo).toMatch(/^\d{8}-\d{3}-EXP$/);

    // Changing the template between export and reexport must not affect the ALREADY-assigned
    // number - reexport reuses it verbatim (Plan 20 Global Constraints: immutability).
    const admin = await mkUser("reexport-template-admin", Role.ADMIN);
    await setSageConfig(admin.id, { billNoTemplate: "CHANGED-{YYYYMMDD}-{SEQ}" });

    const second = await buildSageExport([report.id], { reexport: true });
    expect(second.csv).toContain("42.00");
    expect(second.reports[0].sageBillNo).toBe(billNo); // unchanged despite the template edit

    const dbReport = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(dbReport.exportedAt?.getTime()).toBe(stampedAt!.getTime());
    expect(dbReport.sageBillNo).toBe(billNo);

    const reexportLog = await db.auditLog.findFirst({ where: { targetId: report.id, action: "report.sage_reexport" } });
    expect(reexportLog).not.toBeNull();
  });
});

// Plan 20 (user: "in the sage export, the bill number needs to be changed", revised
// mid-flight to be finance-customizable). Default template {YYYYMMDD}-{SEQ}-EXP unless
// configured; the day's sequence is read structurally (sageBillDate/sageBillSeq), not parsed
// from rendered strings, so these tests derive the "current max seq for today" the same way
// (a fresh DB query) rather than assuming a specific starting number - other tests earlier in
// this file may already have assigned bill numbers for today.
describe("buildSageExport: home currency", () => {
  it("emits BASECURR/CURRENCY = the org home currency (EUR)", async () => {
    const admin = await mkUser("hc-admin", Role.ADMIN);
    const category = await mkCategory("hc", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Eve Owner",
      reportName: `HC ${Math.random()}`,
      decidedAt: new Date("2031-04-15T00:00:00.000Z"),
      receipts: [{ merchant: "Cafe", reason: "Lunch", total: "100.00", categoryId: category.id }],
    });
    try {
      await setSetting(admin.id, "homeCurrency", "EUR");
      const { csv } = await buildSageExport([report.id]);
      const withoutBom = csv.startsWith("﻿") ? csv.slice(1) : csv;
      const lines = withoutBom.trim().split("\r\n");
      const header = lines[0].split(",");
      const bi = header.indexOf("BASECURR");
      const ci = header.indexOf("CURRENCY");
      expect(bi).toBeGreaterThanOrEqual(0);
      for (const line of lines.slice(1)) {
        const cells = line.split(",");
        expect(cells[bi]).toBe("EUR");
        expect(cells[ci]).toBe("EUR");
      }
    } finally {
      // homeCurrency is a shared AppSetting — never leave it non-default for other db-suite files.
      await db.appSetting.deleteMany({ where: { key: "homeCurrency" } });
    }
  });
});

describe("buildSageExport: BILL_NO (Plan 20)", () => {
  function todayCompact(): string {
    const now = new Date();
    return `${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, "0")}${String(now.getUTCDate()).padStart(2, "0")}`;
  }

  async function currentMaxSeqToday(): Promise<number> {
    const agg = await db.expenseReport.aggregate({
      where: { sageBillDate: todayCompact() },
      _max: { sageBillSeq: true },
    });
    return agg._max.sageBillSeq ?? -1;
  }

  // (a) first export of the day -> -000-EXP (relative to whatever today's sequence already
  // is at the start of this test), second report in the SAME BATCH -> next seq.
  it("(a) a batch of two reports gets sequential seq numbers, default template {YYYYMMDD}-{SEQ}-EXP", async () => {
    const startSeq = await currentMaxSeqToday();
    const category = await mkCategory("billno-a", "6000");
    const { report: reportA } = await mkApprovedReport({
      ownerName: "BillNo A1", reportName: `BillNo A1 ${Math.random()}`, decidedAt: new Date("2031-05-01"),
      receipts: [{ merchant: "M1", reason: "x", total: "10.00", categoryId: category.id }],
    });
    const { report: reportB } = await mkApprovedReport({
      ownerName: "BillNo A2", reportName: `BillNo A2 ${Math.random()}`, decidedAt: new Date("2031-05-02"),
      receipts: [{ merchant: "M2", reason: "x", total: "20.00", categoryId: category.id }],
    });

    const { reports } = await buildSageExport([reportA.id, reportB.id]);
    const billNoA = reports.find((r) => r.id === reportA.id)!.sageBillNo!;
    const billNoB = reports.find((r) => r.id === reportB.id)!.sageBillNo!;

    expect(billNoA).toBe(`${todayCompact()}-${String(startSeq + 1).padStart(3, "0")}-EXP`);
    expect(billNoB).toBe(`${todayCompact()}-${String(startSeq + 2).padStart(3, "0")}-EXP`);
  });

  // (b) a SECOND, separate batch the same day continues the sequence (doesn't restart).
  it("(b) a second batch the same day continues the sequence, not restarting at -000-", async () => {
    const category = await mkCategory("billno-b", "6000");
    const { report: report1 } = await mkApprovedReport({
      ownerName: "BillNo B1", reportName: `BillNo B1 ${Math.random()}`, decidedAt: new Date("2031-05-03"),
      receipts: [{ merchant: "M1", reason: "x", total: "5.00", categoryId: category.id }],
    });
    const { reports: firstBatch } = await buildSageExport([report1.id]);
    const firstSeq = Number(firstBatch[0].sageBillNo!.match(/^\d{8}-(\d+)-EXP$/)![1]);

    const { report: report2 } = await mkApprovedReport({
      ownerName: "BillNo B2", reportName: `BillNo B2 ${Math.random()}`, decidedAt: new Date("2031-05-04"),
      receipts: [{ merchant: "M2", reason: "x", total: "6.00", categoryId: category.id }],
    });
    const { reports: secondBatch } = await buildSageExport([report2.id]);
    const secondSeq = Number(secondBatch[0].sageBillNo!.match(/^\d{8}-(\d+)-EXP$/)![1]);

    expect(secondSeq).toBe(firstSeq + 1); // continues, doesn't restart
  });

  // (d) legacy backfill-on-touch: a report already exported before this feature existed (no
  // stored sageBillNo) gets one assigned the first time it's RE-exported, then keeps it.
  it("(d) a legacy already-exported report with no sageBillNo gets one assigned on reexport, and keeps it thereafter", async () => {
    const category = await mkCategory("billno-legacy", "6000");
    const owner = await mkUser("billno-legacy");
    const legacyReport = await db.expenseReport.create({
      data: {
        name: `Legacy Report ${Math.random()}`,
        ownerId: owner.id,
        status: ReportStatus.APPROVED,
        decidedAt: new Date("2031-04-01"),
        exportedAt: new Date("2031-04-01"), // already exported, pre-Plan-20 - no sageBillNo
      },
    });
    await db.receipt.create({
      data: {
        imagePath: "/nonexistent.jpg", source: ReceiptSource.WEB, ownerId: owner.id,
        entityId: await defaultEntityId(), reportId: legacyReport.id, categoryId: category.id,
        merchant: "Legacy Merchant", reason: "x", currency: "CAD", total: "15.00",
      },
    });

    const before = await db.expenseReport.findUniqueOrThrow({ where: { id: legacyReport.id } });
    expect(before.sageBillNo).toBeNull();

    const { reports: firstReexport } = await buildSageExport([legacyReport.id], { reexport: true });
    const assigned = firstReexport[0].sageBillNo;
    expect(assigned).toMatch(/^\d{8}-\d{3}-EXP$/);

    const { reports: secondReexport } = await buildSageExport([legacyReport.id], { reexport: true });
    expect(secondReexport[0].sageBillNo).toBe(assigned); // keeps the backfilled number thereafter
  });

  // (e) a custom template renders NEW assignments accordingly; previously-assigned numbers
  // (under whatever template was active at THEIR assignment time) never re-render.
  it("(e) a custom template renders new assignments accordingly; old assignments keep their original string", async () => {
    const category = await mkCategory("billno-custom", "6000");
    const admin = await mkUser("billno-custom-admin", Role.ADMIN);

    // Assigned under the default template.
    const { report: reportOld } = await mkApprovedReport({
      ownerName: "Old Template", reportName: `Old Template ${Math.random()}`, decidedAt: new Date("2031-05-05"),
      receipts: [{ merchant: "M1", reason: "x", total: "7.00", categoryId: category.id }],
    });
    const { reports: oldBatch } = await buildSageExport([reportOld.id]);
    const oldBillNo = oldBatch[0].sageBillNo!;
    expect(oldBillNo).toMatch(/-EXP$/);

    // Switch the template, then assign a NEW report.
    await setSageConfig(admin.id, { billNoTemplate: "EXP/{YYYYMMDD}/{SEQ}" });
    const { report: reportNew } = await mkApprovedReport({
      ownerName: "New Template", reportName: `New Template ${Math.random()}`, decidedAt: new Date("2031-05-06"),
      receipts: [{ merchant: "M2", reason: "x", total: "8.00", categoryId: category.id }],
    });
    const { reports: newBatch } = await buildSageExport([reportNew.id]);
    const newBillNo = newBatch[0].sageBillNo!;
    expect(newBillNo).toMatch(new RegExp(`^EXP/${todayCompact()}/\\d+$`));

    // Re-download the OLD one - still the original (default-template) string, unaffected by
    // the template change.
    const { reports: oldReexport } = await buildSageExport([reportOld.id], { reexport: true });
    expect(oldReexport[0].sageBillNo).toBe(oldBillNo);
  });

  // (g) concurrent exports of DIFFERENT reports both succeed with distinct numbers - the
  // retry-once wrapper either avoids the race entirely or absorbs it transparently.
  it("(g) two concurrent exports of different reports both succeed with distinct bill numbers, no /bill number/ leak", async () => {
    const category = await mkCategory("billno-concurrent", "6000");
    const { report: reportX } = await mkApprovedReport({
      ownerName: "Concurrent X", reportName: `Concurrent X ${Math.random()}`, decidedAt: new Date("2031-05-07"),
      receipts: [{ merchant: "MX", reason: "x", total: "11.00", categoryId: category.id }],
    });
    const { report: reportY } = await mkApprovedReport({
      ownerName: "Concurrent Y", reportName: `Concurrent Y ${Math.random()}`, decidedAt: new Date("2031-05-08"),
      receipts: [{ merchant: "MY", reason: "x", total: "12.00", categoryId: category.id }],
    });

    const [resultX, resultY] = await Promise.all([buildSageExport([reportX.id]), buildSageExport([reportY.id])]);

    expect(resultX.reports[0].sageBillNo).toMatch(/^\d{8}-\d{3}-EXP$/);
    expect(resultY.reports[0].sageBillNo).toMatch(/^\d{8}-\d{3}-EXP$/);
    expect(resultX.reports[0].sageBillNo).not.toBe(resultY.reports[0].sageBillNo);
  });

  // (h) the CSV's BILL_NO cell equals the stored sageBillNo value exactly.
  it("(h) the CSV BILL_NO cell matches the stored sageBillNo exactly", async () => {
    const category = await mkCategory("billno-csv-match", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "CSV Match", reportName: `CSV Match ${Math.random()}`, decidedAt: new Date("2031-05-09"),
      receipts: [{ merchant: "M1", reason: "x", total: "9.00", categoryId: category.id }],
    });

    const { csv, reports } = await buildSageExport([report.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    const billNoIdx = HEADER_COLS.indexOf("BILL_NO");
    expect(lines[1].split(",")[billNoIdx]).toBe(reports[0].sageBillNo);
  });
});

// Plan 20's setSetting-level deep validation for sageBillNoTemplate (rejects a template
// missing {SEQ}, with an unknown token, with illegal characters, empty, or too long) is
// REMOVED as of Spec E Task 3: sageBillNoTemplate is no longer its own setting key, and
// exportConfig (its replacement's container) only gets outer-shape validation at this layer
// (see settings.ts's setSettingTx) - deep per-field validation of a target's config moves to
// that target's adapter (Task 5/6), which re-creates this exact rule set. See
// tests/unit/settings.test.ts for the outer-shape validation that DOES still live here.

// Plan 18 (user: "in the export there's no tax? That's the issue"): AMOUNT switches to NET
// (tip stays in), every line gets one TAX_LINE_NO/TAX_AMOUNT/TAX_DETAILID trio, and the two
// TAX_DETAILID names become configurable settings (exempt defaults; taxable has no default
// and blocks a taxed export until configured).
describe("buildSageExport: tax columns (Plan 18)", () => {
  const amountIdx = HEADER_COLS.indexOf("AMOUNT");
  const taxLineNoIdx = HEADER_COLS.indexOf("TAX_LINE_NO");
  const taxAmountIdx = HEADER_COLS.indexOf("TAX_AMOUNT");
  const taxDetailIdx = HEADER_COLS.indexOf("TAX_DETAILID");

  function taxCols(line: string): { amount: string; taxLineNo: string; taxAmount: string; taxDetail: string } {
    const cells = line.split(",");
    return { amount: cells[amountIdx], taxLineNo: cells[taxLineNoIdx], taxAmount: cells[taxAmountIdx], taxDetail: cells[taxDetailIdx] };
  }

  // (a) The user's real sandbox export line, replayed: a zero-tax-rows receipt, CAD 36.75.
  // Mirrors the shape of a real sandbox export line (entity/department codes are
  // arbitrary Sage-side identifiers - only the export's FORMAT needs to match, so this uses
  // freshly-generated unique codes rather than hardcoding literals that would collide with
  // themselves across repeated test runs against a shared DB).
  it("(a) zero-tax receipt, CAD 36.75: AMOUNT unchanged, TAX_AMOUNT 0.00, TAX_DETAILID defaults to \"GST Exempt Purchase\" (taxable unset)", async () => {
    const category = await mkCategory("regression-36-75", "6000");
    const entity = await mkEntity("regression-36-75");
    const dept = await mkDepartment("regression-36-75");
    const { report } = await mkApprovedReport({
      ownerName: "Regression Owner",
      reportName: `Regression Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-20"),
      ownerDepartmentId: dept.id,
      receipts: [{ merchant: "Real Merchant", reason: "x", total: "36.75", categoryId: category.id, entityId: entity.id }],
    });

    const { csv } = await buildSageExport([report.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    expect(lines).toHaveLength(2);
    const cells = lines[1].split(",");
    expect(taxCols(lines[1])).toEqual({ amount: "36.75", taxLineNo: "1", taxAmount: "0.00", taxDetail: "GST Exempt Purchase" });
    expect(cells[HEADER_COLS.indexOf("LOCATION_ID")]).toBe(entity.code);
    expect(cells[HEADER_COLS.indexOf("DEPT_ID")]).toBe(dept.code);
  });

  // (b) GST 4.99 on CAD 104.74 -> net AMOUNT 99.75, TAX_AMOUNT 4.99, the configured taxable name.
  it("(b) GST 4.99 on CAD 104.74: AMOUNT 99.75 (net), TAX_AMOUNT 4.99, TAX_DETAILID = configured taxable name", async () => {
    const admin = await mkUser("admin-b", Role.ADMIN);
    await setSageConfig(admin.id, { taxDetailTaxable: "GST Taxable Purchase" });
    const category = await mkCategory("gst-basic", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "GST Owner",
      reportName: `GST Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-21"),
      receipts: [
        {
          merchant: "Taxed Merchant",
          reason: "x",
          total: "104.74",
          categoryId: category.id,
          taxes: [{ type: TaxType.GST, amount: "4.99" }],
        },
      ],
    });

    const { csv } = await buildSageExport([report.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    expect(taxCols(lines[1])).toEqual({ amount: "99.75", taxLineNo: "1", taxAmount: "4.99", taxDetail: "GST Taxable Purchase" });
  });

  // (c) Tipped receipt: total 125.68 (INCLUDES a 20.94 tip), GST 4.99 -> net AMOUNT 120.69.
  // The tip is not tax and stays IN the net amount (only the tax total is subtracted).
  it("(c) tipped receipt: total 125.68 (tip 20.94 included), GST 4.99 -> AMOUNT 120.69 (net keeps the tip)", async () => {
    const admin = await mkUser("admin-c", Role.ADMIN);
    await setSageConfig(admin.id, { taxDetailTaxable: "GST Taxable Purchase" });
    const category = await mkCategory("tipped", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Tipped Owner",
      reportName: `Tipped Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-22"),
      receipts: [
        {
          merchant: "Earls",
          reason: "x",
          total: "125.68", // tip-inclusive total, per Plan 15's tip convention
          categoryId: category.id,
          taxes: [{ type: TaxType.GST, amount: "4.99" }],
        },
      ],
    });

    const { csv } = await buildSageExport([report.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    expect(taxCols(lines[1])).toEqual({ amount: "120.69", taxLineNo: "1", taxAmount: "4.99", taxDetail: "GST Taxable Purchase" });
  });

  // (d) BC: GST 5.00 + PST 7.00 on 112.00 -> ONE tax line with the SUMMED amount (12.00), not
  // two separate lines - matches a real-world Sage import's format (one tax trio per receipt line).
  it("(d) BC GST 5.00 + PST 7.00 on 112.00: AMOUNT 100.00 (net), ONE tax line, TAX_AMOUNT 12.00 (summed)", async () => {
    const admin = await mkUser("admin-d", Role.ADMIN);
    await setSageConfig(admin.id, { taxDetailTaxable: "GST/PST Taxable Purchase" });
    const category = await mkCategory("bc-two-tax", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "BC Owner",
      reportName: `BC Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-23"),
      receipts: [
        {
          merchant: "BC Merchant",
          reason: "x",
          total: "112.00",
          categoryId: category.id,
          taxes: [
            { type: TaxType.GST, amount: "5.00" },
            { type: TaxType.PST, amount: "7.00" },
          ],
        },
      ],
    });

    const { csv } = await buildSageExport([report.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    expect(lines).toHaveLength(2); // header + exactly ONE receipt line, not one per tax component
    expect(taxCols(lines[1])).toEqual({ amount: "100.00", taxLineNo: "1", taxAmount: "12.00", taxDetail: "GST/PST Taxable Purchase" });
  });

  // (e) USD receipt: the receipt's own CAD homeAmount is used for AMOUNT, and each tax row's
  // CAD homeAmount (not its original-currency amount) is used for TAX_AMOUNT - matching
  // receiptTaxCadTotal/taxCadAmount's existing homeAmount-preferred convention.
  it("(e) USD receipt with tax homeAmounts: CAD tax used for TAX_AMOUNT, CAD homeAmount used for AMOUNT", async () => {
    const admin = await mkUser("admin-e", Role.ADMIN);
    await setSageConfig(admin.id, { taxDetailTaxable: "US Sales Tax Taxable Purchase" });
    const category = await mkCategory("usd-tax", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "USD Owner",
      reportName: `USD Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-24"),
      receipts: [
        {
          merchant: "US Merchant",
          reason: "x",
          currency: "USD",
          total: "100.00", // original currency (USD)
          homeAmount: "135.00", // CAD equivalent, used for AMOUNT
          categoryId: category.id,
          taxes: [{ type: TaxType.US_SALES_TAX, amount: "8.00", homeAmount: "10.80" }],
        },
      ],
    });

    const { csv } = await buildSageExport([report.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    // 135.00 (CAD homeAmount) - 10.80 (CAD tax homeAmount) = 124.20
    expect(taxCols(lines[1])).toEqual({ amount: "124.20", taxLineNo: "1", taxAmount: "10.80", taxDetail: "US Sales Tax Taxable Purchase" });
  });

  // (f) A taxed line with NO configured taxable name blocks the WHOLE export, by name,
  // pointing at where to fix it - and must not stamp exportedAt (the existing
  // pre-write-validation transaction covers this the same way the entity/sage-code checks do).
  it("(f) taxed line + sageTaxDetailTaxable UNSET: blocks with /sage tax detail/, exportedAt stays untouched", async () => {
    const category = await mkCategory("unset-taxable", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Unset Taxable Owner",
      reportName: `Unset Taxable Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-25"),
      receipts: [
        {
          merchant: "Taxed But Unconfigured",
          reason: "x",
          total: "50.00",
          categoryId: category.id,
          taxes: [{ type: TaxType.GST, amount: "2.38" }],
        },
      ],
    });

    await expect(buildSageExport([report.id])).rejects.toThrow(/sage tax detail/);
    // Also names where to fix it, per the plan's binding error text.
    await expect(buildSageExport([report.id])).rejects.toThrow(/Admin.*Sage dimensions/);

    const dbReport = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(dbReport.exportedAt).toBeNull();
  });

  // (g) All-exempt exports never require the taxable name at all - matches a real-world
  // sample's history (every row of a real sample import was exempt). Exercises multiple
  // zero-tax receipts across multiple reports, taxable left unset throughout.
  it("(g) exempt-only export (multiple zero-tax receipts, multiple reports) succeeds with taxable unset", async () => {
    const category = await mkCategory("exempt-only", "6000");
    const { report: report1 } = await mkApprovedReport({
      ownerName: "Exempt Owner 1",
      reportName: `Exempt Trip 1 ${Math.random()}`,
      decidedAt: new Date("2031-05-26"),
      receipts: [
        { merchant: "Exempt Merchant A", reason: "x", total: "10.00", categoryId: category.id },
        { merchant: "Exempt Merchant B", reason: "x", total: "20.00", categoryId: category.id },
      ],
    });
    const { report: report2 } = await mkApprovedReport({
      ownerName: "Exempt Owner 2",
      reportName: `Exempt Trip 2 ${Math.random()}`,
      decidedAt: new Date("2031-05-27"),
      receipts: [{ merchant: "Exempt Merchant C", reason: "x", total: "30.00", categoryId: category.id }],
    });

    const { csv, reports } = await buildSageExport([report1.id, report2.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    expect(lines).toHaveLength(4); // header + 3 receipt lines
    for (const line of lines.slice(1)) {
      expect(taxCols(line)).toMatchObject({ taxLineNo: "1", taxAmount: "0.00", taxDetail: "GST Exempt Purchase" });
    }
    expect(reports.every((r) => r.exportedAt !== null)).toBe(true);
  });

  // A configured (non-default) exempt name is honored - the "GST Exempt Purchase" default
  // only applies when sageTaxDetailExempt is genuinely unset.
  it("a configured sageTaxDetailExempt overrides the default exempt name", async () => {
    const admin = await mkUser("admin-exempt-override", Role.ADMIN);
    await setSageConfig(admin.id, { taxDetailExempt: "Custom Exempt Detail" });
    const category = await mkCategory("custom-exempt", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Custom Exempt Owner",
      reportName: `Custom Exempt Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-28"),
      receipts: [{ merchant: "Merchant", reason: "x", total: "15.00", categoryId: category.id }],
    });

    const { csv } = await buildSageExport([report.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    expect(taxCols(lines[1]).taxDetail).toBe("Custom Exempt Detail");
  });

  // A report mixing a taxed and an exempt receipt: each LINE gets its own correct trio (the
  // taxable-required rule and the per-line TAX_DETAILID choice are independent per line).
  it("a report with one taxed and one exempt receipt: each line gets its own correct trio", async () => {
    const admin = await mkUser("admin-mixed", Role.ADMIN);
    await setSageConfig(admin.id, { taxDetailTaxable: "Mixed Taxable Purchase" });
    const category = await mkCategory("mixed", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Mixed Owner",
      reportName: `Mixed Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-29"),
      receipts: [
        { merchant: "Taxed One", reason: "taxed-line-reason", total: "50.00", categoryId: category.id, taxes: [{ type: TaxType.GST, amount: "2.38" }] },
        { merchant: "Exempt One", reason: "exempt-line-reason", total: "10.00", categoryId: category.id },
      ],
    });

    const { csv } = await buildSageExport([report.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    expect(lines).toHaveLength(3);
    // Merchant doesn't appear in any Sage column (same precedent as the DEPT_ID test above) -
    // disambiguate by MEMO (receipt.reason), which does.
    const taxedLine = lines.find((l) => l.includes("taxed-line-reason"))!;
    const exemptLine = lines.find((l) => l.includes("exempt-line-reason"))!;
    expect(taxCols(taxedLine)).toEqual({ amount: "47.62", taxLineNo: "1", taxAmount: "2.38", taxDetail: "Mixed Taxable Purchase" });
    expect(taxCols(exemptLine)).toEqual({ amount: "10.00", taxLineNo: "1", taxAmount: "0.00", taxDetail: "GST Exempt Purchase" });
  });

  // Reclaimability (PST never reclaimable, etc.) must not affect the export: TAX_AMOUNT sums
  // ALL of a receipt's tax rows regardless of reclaimable, matching receiptTaxCadTotal's own
  // (non-reclaimable-only) default behavior when called with no opts.
  it("TAX_AMOUNT sums every tax row regardless of reclaimable status", async () => {
    const admin = await mkUser("admin-reclaim", Role.ADMIN);
    await setSageConfig(admin.id, { taxDetailTaxable: "Reclaim Test Taxable" });
    const category = await mkCategory("reclaim-irrelevant", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Reclaim Owner",
      reportName: `Reclaim Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-30"),
      receipts: [
        {
          merchant: "BC Merchant",
          reason: "x",
          total: "112.00",
          categoryId: category.id,
          taxes: [
            { type: TaxType.GST, amount: "5.00", reclaimable: true },
            { type: TaxType.PST, amount: "7.00", reclaimable: false }, // never reclaimable, still counted
          ],
        },
      ],
    });

    const { csv } = await buildSageExport([report.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    expect(taxCols(lines[1]).taxAmount).toBe("12.00");
  });

  // Plan 18 fix round (Minor finding): an inferred tax row (Plan 16 Task 4 - back-computed
  // from the total + jurisdiction, never receipt-printed) must count exactly like a printed
  // one for export purposes - same $10 AB style fixture used elsewhere in this codebase
  // (10/1.05x0.05 = 0.48 inferred GST, subtotal 9.52).
  it("an inferred:true GST row counts exactly like a printed one: AMOUNT 9.52, TAX_AMOUNT 0.48, taxable detail name", async () => {
    const admin = await mkUser("admin-inferred", Role.ADMIN);
    await setSageConfig(admin.id, { taxDetailTaxable: "Inferred Taxable Purchase" });
    const category = await mkCategory("inferred-tax", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Inferred Owner",
      reportName: `Inferred Trip ${Math.random()}`,
      decidedAt: new Date("2031-05-31"),
      receipts: [
        {
          merchant: "AB Merchant",
          reason: "x",
          total: "10.00",
          categoryId: category.id,
          taxes: [{ type: TaxType.GST, amount: "0.48", inferred: true }],
        },
      ],
    });

    const { csv } = await buildSageExport([report.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    expect(taxCols(lines[1])).toEqual({ amount: "9.52", taxLineNo: "1", taxAmount: "0.48", taxDetail: "Inferred Taxable Purchase" });
  });

  // Plan 18 fix round (Important finding): before this task, gross AMOUNT was positive by
  // construction; net has no such guarantee. A tax total exceeding the receipt's own CAD
  // amount (a bad manual entry - tax amount is only validated as a number, no upper bound
  // tying it to the total) must block the WHOLE export rather than silently exporting a
  // negative AMOUNT to Sage - same atomic, no-partial-write contract as every other
  // pre-write check (exportedAt must stay untouched).
  it("tax exceeding the receipt's CAD total blocks the whole export with /tax exceeds/, naming the receipt, exportedAt untouched", async () => {
    const admin = await mkUser("admin-negative", Role.ADMIN);
    await setSageConfig(admin.id, { taxDetailTaxable: "Whatever Taxable" });
    const category = await mkCategory("negative-amount", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Negative Owner",
      reportName: `Negative Trip ${Math.random()}`,
      decidedAt: new Date("2031-06-02"),
      receipts: [
        {
          merchant: "Overtaxed Merchant",
          reason: "x",
          total: "10.00",
          categoryId: category.id,
          // A bad manual tax entry: 15.00 tax on a 10.00 receipt would net to -5.00.
          taxes: [{ type: TaxType.GST, amount: "15.00" }],
        },
      ],
    });

    await expect(buildSageExport([report.id])).rejects.toThrow(/tax exceeds/);
    await expect(buildSageExport([report.id])).rejects.toThrow(/Overtaxed Merchant/);

    const dbReport = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(dbReport.exportedAt).toBeNull();
  });

  // A tax total EQUAL to the receipt's CAD total (net = 0.00) is legitimate, not blocked -
  // only strictly GREATER than the total (which would go negative) is an error.
  it("tax exactly equal to the receipt's CAD total is allowed (net AMOUNT 0.00, not blocked)", async () => {
    const admin = await mkUser("admin-zero-net", Role.ADMIN);
    await setSageConfig(admin.id, { taxDetailTaxable: "Zero Net Taxable" });
    const category = await mkCategory("zero-net", "6000");
    const { report } = await mkApprovedReport({
      ownerName: "Zero Net Owner",
      reportName: `Zero Net Trip ${Math.random()}`,
      decidedAt: new Date("2031-06-03"),
      receipts: [
        { merchant: "Exact Merchant", reason: "x", total: "10.00", categoryId: category.id, taxes: [{ type: TaxType.GST, amount: "10.00" }] },
      ],
    });

    const { csv } = await buildSageExport([report.id]);
    const lines = (csv.startsWith("﻿") ? csv.slice(1) : csv).trim().split("\r\n");
    expect(taxCols(lines[1])).toEqual({ amount: "0.00", taxLineNo: "1", taxAmount: "10.00", taxDetail: "Zero Net Taxable" });
  });

  // Plan 18's setSetting-level deep validation for sageTaxDetailTaxable/sageTaxDetailExempt
  // (rejects empty/whitespace-only, trims before storing) is REMOVED as of Spec E Task 3 for
  // the same reason as the sageBillNoTemplate validation block above: neither is its own
  // setting key anymore, and exportConfig only gets outer-shape validation at this layer -
  // deep per-field validation moves to the Sage adapter (Task 5/6).
});

// Plan 20 (i): finance (non-admin) can set the BILL_NO template (and the tax-detail names)
// via POST /api/finance/rules, not just an admin via /api/admin/settings.
describe("POST /api/finance/rules: Plan 20 sage keys (i)", () => {
  function financeReq(body: unknown) {
    return new NextRequest("http://localhost:3000/api/finance/rules", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
      body: JSON.stringify(body),
    });
  }

  it("a FINANCE (non-admin) user can set sageBillNoTemplate via /api/finance/rules", async () => {
    const finance = await mkUser("finance-rules-billno", Role.FINANCE);
    mockedAuth.mockResolvedValue({ user: { id: finance.id, role: Role.FINANCE } } as never);

    // Spec E Task 10: per-target { targetId, config } body, adapter-validated.
    const res = await financeRulesPOST(
      financeReq({ targetId: "sage-intacct", config: { billNoTemplate: "EXP-{YYYYMMDD}-{SEQ}" } })
    );
    expect(res.status).toBe(200);

    // Folded into exportConfig["sage-intacct"].billNoTemplate, not its own row.
    const settings = await getSettings();
    expect(getExportConfigField(settings, "sage-intacct", "billNoTemplate")).toBe("EXP-{YYYYMMDD}-{SEQ}");

    // Cleanup: this test's own FINANCE-role user (see tests/db/me-summary.test.ts's Plan 19
    // report for why - another test file elsewhere does a blanket
    // db.user.deleteMany({where:{role:FINANCE}}) and a lingering FINANCE user can trip it if
    // it ever owns a receipt; this one doesn't, but tidying up is cheap and avoids relying on
    // that not mattering).
    await db.user.delete({ where: { id: finance.id } });
  });

  it("a FINANCE user can also set the two tax-detail names via the same route", async () => {
    const finance = await mkUser("finance-rules-taxdetail", Role.FINANCE);
    mockedAuth.mockResolvedValue({ user: { id: finance.id, role: Role.FINANCE } } as never);

    const res = await financeRulesPOST(
      financeReq({
        targetId: "sage-intacct",
        config: { taxDetailTaxable: "Finance Taxable", taxDetailExempt: "Finance Exempt" },
      })
    );
    expect(res.status).toBe(200);

    const settings = await getSettings();
    expect(getExportConfigField(settings, "sage-intacct", "taxDetailTaxable")).toBe("Finance Taxable");
    expect(getExportConfigField(settings, "sage-intacct", "taxDetailExempt")).toBe("Finance Exempt");

    await db.user.delete({ where: { id: finance.id } });
  });

  it("rejects an EMPLOYEE (403) - the route stays FINANCE|ADMIN gated", async () => {
    const employee = await mkUser("employee-rules-billno");
    mockedAuth.mockResolvedValue({ user: { id: employee.id, role: Role.EMPLOYEE } } as never);

    const res = await financeRulesPOST(
      financeReq({ targetId: "sage-intacct", config: { billNoTemplate: "{YYYYMMDD}-{SEQ}" } })
    );
    expect(res.status).toBe(403);
  });

  // Spec E Task 10: deep BILL_NO-template validation (must contain {SEQ}, charset/length
  // limits) now lives in the Sage adapter's validateConfig and is enforced by this route again
  // — a missing-{SEQ} template is REJECTED (400, error contains "template" per Plan 20) and the
  // stored value is left untouched. (Between Task 3 and Task 10 this rule briefly moved off the
  // route; Task 10 re-homes it in the adapter and the route calls it before persisting.)
  it("rejects a template missing {SEQ} (adapter validateConfig, 400 /template/) and does not persist it", async () => {
    const finance = await mkUser("finance-rules-invalid-template", Role.FINANCE);
    mockedAuth.mockResolvedValue({ user: { id: finance.id, role: Role.FINANCE } } as never);

    const before = getExportConfigField(await getSettings(), "sage-intacct", "billNoTemplate");

    const res = await financeRulesPOST(
      financeReq({ targetId: "sage-intacct", config: { billNoTemplate: "{YYYYMMDD}-EXP" } })
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/template/);

    const after = getExportConfigField(await getSettings(), "sage-intacct", "billNoTemplate");
    expect(after).toBe(before);

    await db.user.delete({ where: { id: finance.id } });
  });
});

// Fix 2 (final-fix): /api/admin/settings, which folds sageBillNoTemplate/tax-detail names
// into exportConfig["sage-intacct"], now runs the Sage adapter's validateConfig before
// persisting (closing the asymmetry with /api/finance/rules) — a missing-{SEQ} template is
// rejected (400 /template/) and NOT persisted; a valid one still persists.
describe("POST /api/admin/settings: sage exportConfig validation (Fix 2)", () => {
  function adminReq(body: unknown) {
    return new NextRequest("http://localhost:3000/api/admin/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
      body: JSON.stringify(body),
    });
  }

  it("rejects a sageBillNoTemplate missing {SEQ} (400 /template/), leaving the stored value untouched", async () => {
    const admin = await mkUser("admin-settings-invalid-template", Role.ADMIN);
    mockedAuth.mockResolvedValue({ user: { id: admin.id, role: Role.ADMIN } } as never);

    const before = getExportConfigField(await getSettings(), "sage-intacct", "billNoTemplate");

    const res = await adminSettingsPOST(adminReq({ sageBillNoTemplate: "{YYYYMMDD}-EXP" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/template/);

    const after = getExportConfigField(await getSettings(), "sage-intacct", "billNoTemplate");
    expect(after).toBe(before);
  });

  it("persists a valid sageBillNoTemplate", async () => {
    const admin = await mkUser("admin-settings-valid-template", Role.ADMIN);
    mockedAuth.mockResolvedValue({ user: { id: admin.id, role: Role.ADMIN } } as never);

    const res = await adminSettingsPOST(adminReq({ sageBillNoTemplate: "ADM-{YYYYMMDD}-{SEQ}" }));
    expect(res.status).toBe(200);
    expect(getExportConfigField(await getSettings(), "sage-intacct", "billNoTemplate")).toBe("ADM-{YYYYMMDD}-{SEQ}");
  });
});
