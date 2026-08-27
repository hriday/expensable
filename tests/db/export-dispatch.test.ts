import { describe, it, expect, afterAll, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";

// Spec E Task 8: the export-dispatch route builds via the ACTIVE adapter (not buildSageExport
// directly). Auth is mocked the same way every other finance route test mocks it.
vi.mock("@/auth", () => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

import { auth } from "@/auth";
import { POST, GET } from "@/app/api/finance/accounting-export/route";
import { buildSageExport } from "@/lib/sage";
import { setSetting } from "@/lib/settings";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();
afterAll(() => db.$disconnect());

beforeEach(async () => {
  await db.appSetting.deleteMany({ where: { key: { in: ["activeExportTarget", "exportConfig"] } } });
});

function session(user: { id: string; role: Role }) {
  return { user: { id: user.id, role: user.role } };
}

function uniqueCode(prefix: string): string {
  return `${prefix}${Math.floor(Math.random() * 1_000_000)}`;
}

async function mkUser(tag: string, role: Role = Role.EMPLOYEE, departmentId?: string | null) {
  return db.user.create({
    data: {
      email: `dispatch-${tag}-${Date.now()}-${Math.random()}@dispatch.test`,
      displayName: tag,
      role,
      departmentId: departmentId ?? null,
    },
  });
}

async function mkCategory(tag: string, glCode: string | null) {
  return db.category.create({
    data: { name: `dispatch-cat-${tag}-${Date.now()}-${Math.random()}`, description: tag, glCode },
  });
}

async function mkEntity(tag: string) {
  return db.entity.create({
    data: { name: `dispatch-entity-${tag}-${Date.now()}-${Math.random()}`, code: uniqueCode("DE"), active: true },
  });
}

async function mkApprovedReportWithReceipt(opts: {
  ownerId: string;
  categoryId: string;
  entityId: string;
  merchant: string;
  reason: string;
  total: string;
}) {
  const report = await db.expenseReport.create({
    data: {
      name: `Dispatch Report ${Math.random()}`,
      ownerId: opts.ownerId,
      status: ReportStatus.APPROVED,
      decidedAt: new Date("2031-10-01T00:00:00.000Z"),
    },
  });
  await db.receipt.create({
    data: {
      imagePath: "/nonexistent.jpg",
      source: ReceiptSource.WEB,
      ownerId: opts.ownerId,
      entityId: opts.entityId,
      reportId: report.id,
      categoryId: opts.categoryId,
      merchant: opts.merchant,
      reason: opts.reason,
      currency: "CAD",
      total: opts.total,
      homeAmount: opts.total,
      purchaseDate: new Date("2031-10-01T00:00:00.000Z"),
    },
  });
  return report;
}

function postReq(
  body: unknown,
  opts: { origin?: string | null; reexport?: boolean; path?: string } = {}
): NextRequest {
  const path = opts.path ?? "/api/finance/accounting-export";
  const url = `http://localhost:3000${path}${opts.reexport ? "?reexport=1" : ""}`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const origin = opts.origin === undefined ? "http://localhost:3000" : opts.origin;
  if (origin) headers.Origin = origin;
  return new NextRequest(url, { method: "POST", headers, body: JSON.stringify(body) });
}

describe("POST /api/finance/accounting-export: dispatch via active adapter", () => {
  it("activeExportTarget=custom-csv → streams the generic preset CSV and stamps exportedAt", async () => {
    const admin = await mkUser("csv-admin", Role.ADMIN);
    await setSetting(admin.id, "activeExportTarget", "custom-csv");

    const finance = await mkUser("csv-finance", Role.FINANCE);
    const owner = await mkUser("csv-owner");
    const category = await mkCategory("csv", "6200");
    const entity = await mkEntity("csv");
    const report = await mkApprovedReportWithReceipt({
      ownerId: owner.id,
      categoryId: category.id,
      entityId: entity.id,
      merchant: "CSV Merchant",
      reason: "csv-reason",
      total: "42.00",
    });

    mockedAuth.mockResolvedValue(session(finance) as never);
    const res = await POST(postReq({ reportIds: [report.id] }));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/attachment; filename="export-\d{8}\.csv"/);

    const body = await res.text();
    const withoutBom = body.startsWith("﻿") ? body.slice(1) : body;
    const lines = withoutBom.trim().split("\r\n");
    // custom-csv preset headers: Date, Merchant, GL Code, Amount (CAD)
    expect(lines[0]).toBe("Date,Merchant,GL Code,Amount (CAD)");
    expect(lines[1]).toBe("2031-10-01,CSV Merchant,6200,42.00");

    const refreshed = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();
    expect(refreshed.sageBillNo).toBeNull(); // generic adapter never assigns a BILL_NO
  });

  it("activeExportTarget=sage-intacct → streams byte-identical Sage CSV (golden via reexport)", async () => {
    const admin = await mkUser("sage-admin", Role.ADMIN);
    await setSetting(admin.id, "activeExportTarget", "sage-intacct");

    const finance = await mkUser("sage-finance", Role.FINANCE);
    const owner = await mkUser("sage-owner", Role.EMPLOYEE);
    const category = await mkCategory("sage", "6300");
    const entity = await mkEntity("sage");
    const report = await mkApprovedReportWithReceipt({
      ownerId: owner.id,
      categoryId: category.id,
      entityId: entity.id,
      merchant: "Sage Merchant",
      reason: "sage-reason",
      total: "50.00",
    });

    mockedAuth.mockResolvedValue(session(finance) as never);
    const res = await POST(postReq({ reportIds: [report.id] }));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/attachment; filename="sage-intacct-\d{8}\.csv"/);
    // Compare RAW bytes (not res.text(), which strips the leading UTF-8 BOM per WHATWG decode)
    // to prove the streamed body is byte-for-byte the Sage CSV, BOM included.
    const bodyBytes = Buffer.from(await res.arrayBuffer());

    // Re-derive the same bytes straight from buildSageExport (reexport re-renders the now-
    // exported report from identical persisted state) — must be byte-identical.
    const { csv } = await buildSageExport([report.id], { reexport: true });
    expect(bodyBytes.equals(Buffer.from(csv, "utf8"))).toBe(true);

    const refreshed = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();
    expect(refreshed.sageBillNo).not.toBeNull(); // sage adapter assigns a BILL_NO

    // Fix 1 (parity): Sage still writes its OWN audit action (report.sage_export), NOT the
    // generic report.export — the two paths audit independently.
    const sageAudits = await db.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id },
    });
    expect(sageAudits.map((a) => a.action)).toContain("report.sage_export");
    expect(sageAudits.map((a) => a.action)).not.toContain("report.export");
    expect(sageAudits.find((a) => a.action === "report.sage_export")?.actorId).toBe(finance.id);
  });

  it("activeExportTarget=quickbooks-online (a LIVE adapter) → 400, no download, nothing marked exported", async () => {
    const admin = await mkUser("live-admin", Role.ADMIN);
    await setSetting(admin.id, "activeExportTarget", "quickbooks-online");

    const finance = await mkUser("live-finance", Role.FINANCE);
    const owner = await mkUser("live-owner");
    const category = await mkCategory("live", "6500");
    const entity = await mkEntity("live");
    const report = await mkApprovedReportWithReceipt({
      ownerId: owner.id,
      categoryId: category.id,
      entityId: entity.id,
      merchant: "Live Merchant",
      reason: "live-reason",
      total: "17.00",
    });

    mockedAuth.mockResolvedValue(session(finance) as never);
    const res = await POST(postReq({ reportIds: [report.id] }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe(
      "This is a live-sync target — use its Post action on the Export page instead of Download."
    );

    const refreshed = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).toBeNull();
  });

  it("forbids a non-FINANCE/ADMIN actor (403), no export performed", async () => {
    const admin = await mkUser("emp-admin", Role.ADMIN);
    await setSetting(admin.id, "activeExportTarget", "custom-csv");
    const employee = await mkUser("employee", Role.EMPLOYEE);
    const owner = await mkUser("emp-owner");
    const category = await mkCategory("emp", "6400");
    const entity = await mkEntity("emp");
    const report = await mkApprovedReportWithReceipt({
      ownerId: owner.id,
      categoryId: category.id,
      entityId: entity.id,
      merchant: "Emp Merchant",
      reason: "emp-reason",
      total: "10.00",
    });

    mockedAuth.mockResolvedValue(session(employee) as never);
    const res = await POST(postReq({ reportIds: [report.id] }));
    expect(res.status).toBe(403);

    const refreshed = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).toBeNull();
  });

  it("rejects a request with a missing Origin (403, origin check runs before role gate)", async () => {
    const finance = await mkUser("noorigin-finance", Role.FINANCE);
    mockedAuth.mockResolvedValue(session(finance) as never);
    const res = await POST(postReq({ reportIds: ["whatever"] }, { origin: null }));
    expect(res.status).toBe(403);
  });

});

describe("GET /api/finance/accounting-export: list endpoints preserved", () => {
  it("lists exportable APPROVED reports for FINANCE", async () => {
    const finance = await mkUser("list-finance", Role.FINANCE);
    const owner = await mkUser("list-owner");
    const category = await mkCategory("list", "6600");
    const entity = await mkEntity("list");
    const report = await mkApprovedReportWithReceipt({
      ownerId: owner.id,
      categoryId: category.id,
      entityId: entity.id,
      merchant: "List Merchant",
      reason: "list-reason",
      total: "9.00",
    });

    mockedAuth.mockResolvedValue(session(finance) as never);
    const res = await GET();
    const data = await res.json();
    expect(data.exportable.some((r: { id: string }) => r.id === report.id)).toBe(true);
  });

  it("forbids a non-FINANCE/ADMIN viewer (403)", async () => {
    const employee = await mkUser("list-emp", Role.EMPLOYEE);
    mockedAuth.mockResolvedValue(session(employee) as never);
    const res = await GET();
    expect(res.status).toBe(403);
  });
});
