import { describe, it, expect, afterAll, vi } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

import { auth } from "@/auth";
// Retargeted from the deleted /api/finance/sage back-compat shim to the canonical
// accounting-export route it used to re-export (the GET list endpoint is unchanged).
import { GET } from "@/app/api/finance/accounting-export/route";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();
afterAll(() => db.$disconnect());

function session(role: Role) {
  return { user: { id: `actor-${role}-${Math.random()}`, role } };
}

function uniqueCode(prefix: string): string {
  return `${prefix}${Math.floor(Math.random() * 1_000_000)}`;
}

async function mkUser(tag: string) {
  return db.user.create({
    data: { email: `fsl-${tag}-${Date.now()}-${Math.random()}@fsl.test`, displayName: tag },
  });
}

async function mkCategory(tag: string) {
  return db.category.create({ data: { name: `fsl-cat-${tag}-${Date.now()}-${Math.random()}`, description: tag, glCode: "6000" } });
}

async function mkEntity(tag: string) {
  return db.entity.create({ data: { name: `fsl-entity-${tag}-${Date.now()}-${Math.random()}`, code: uniqueCode("FE") } });
}

// Plan 18 Task 2: the accounting-export list route (src/app/api/finance/accounting-export/
// route.ts) gains per-report distinct entity codes, needed by the export UI's entity chips
// (single entity -> plain chip, more than one -> the "mixed" amber treatment) - extended the
// existing receipts select rather than adding a second query (no N+1), verified here at the
// route level.
describe("GET /api/finance/accounting-export: entityCodes (Plan 18 Task 2)", () => {
  it("a report whose receipts are all on ONE entity: entityCodes is a single-element array", async () => {
    mockedAuth.mockResolvedValue(session("FINANCE") as never);
    const owner = await mkUser("single-entity");
    const category = await mkCategory("single-entity");
    const entity = await mkEntity("single-entity");
    const report = await db.expenseReport.create({
      data: { name: `Single Entity Report ${Math.random()}`, ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2031-05-01") },
    });
    for (const total of ["10.00", "20.00"]) {
      await db.receipt.create({
        data: {
          imagePath: "/nonexistent.jpg", source: ReceiptSource.WEB, ownerId: owner.id,
          entityId: entity.id, reportId: report.id, categoryId: category.id, currency: "CAD", total,
        },
      });
    }

    const res = await GET();
    const data = await res.json();
    const row = data.exportable.find((r: { id: string }) => r.id === report.id);
    expect(row).toBeDefined();
    expect(row.entityCodes).toEqual([entity.code]);
  });

  it("a report whose receipts span TWO entities: entityCodes is a sorted, distinct multi-element array (\"mixed\")", async () => {
    mockedAuth.mockResolvedValue(session("FINANCE") as never);
    const owner = await mkUser("mixed-entity");
    const category = await mkCategory("mixed-entity");
    const entityA = await mkEntity("mixed-a");
    const entityB = await mkEntity("mixed-b");
    const report = await db.expenseReport.create({
      data: { name: `Mixed Entity Report ${Math.random()}`, ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2031-05-02") },
    });
    await db.receipt.create({
      data: { imagePath: "/nonexistent.jpg", source: ReceiptSource.WEB, ownerId: owner.id, entityId: entityA.id, reportId: report.id, categoryId: category.id, currency: "CAD", total: "10.00" },
    });
    // A second receipt on entityA too - proves distinct-ness (entityA must appear only once).
    await db.receipt.create({
      data: { imagePath: "/nonexistent.jpg", source: ReceiptSource.WEB, ownerId: owner.id, entityId: entityA.id, reportId: report.id, categoryId: category.id, currency: "CAD", total: "5.00" },
    });
    await db.receipt.create({
      data: { imagePath: "/nonexistent.jpg", source: ReceiptSource.WEB, ownerId: owner.id, entityId: entityB.id, reportId: report.id, categoryId: category.id, currency: "CAD", total: "20.00" },
    });

    const res = await GET();
    const data = await res.json();
    const row = data.exportable.find((r: { id: string }) => r.id === report.id);
    expect(row).toBeDefined();
    expect(row.entityCodes).toEqual([entityA.code, entityB.code].sort());
    expect(row.entityCodes).toHaveLength(2); // distinct - entityA's two receipts collapse to one entry
  });

  it("entityCodes is also present on the already-exported list", async () => {
    mockedAuth.mockResolvedValue(session("ADMIN") as never);
    const owner = await mkUser("exported-entity");
    const category = await mkCategory("exported-entity");
    const entity = await mkEntity("exported-entity");
    const report = await db.expenseReport.create({
      data: {
        name: `Exported Entity Report ${Math.random()}`, ownerId: owner.id, status: ReportStatus.APPROVED,
        decidedAt: new Date("2031-05-03"), exportedAt: new Date("2031-05-04"),
      },
    });
    await db.receipt.create({
      data: { imagePath: "/nonexistent.jpg", source: ReceiptSource.WEB, ownerId: owner.id, entityId: entity.id, reportId: report.id, categoryId: category.id, currency: "CAD", total: "10.00" },
    });

    const res = await GET();
    const data = await res.json();
    const row = data.exported.find((r: { id: string }) => r.id === report.id);
    expect(row).toBeDefined();
    expect(row.entityCodes).toEqual([entity.code]);
  });

  it("a report with zero receipts: entityCodes is an empty array (not an error)", async () => {
    mockedAuth.mockResolvedValue(session("FINANCE") as never);
    const owner = await mkUser("no-receipts");
    const report = await db.expenseReport.create({
      data: { name: `No Receipts Report ${Math.random()}`, ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2031-05-05") },
    });

    const res = await GET();
    const data = await res.json();
    const row = data.exportable.find((r: { id: string }) => r.id === report.id);
    expect(row).toBeDefined();
    expect(row.entityCodes).toEqual([]);
  });

  it("forbids a non-FINANCE/ADMIN viewer", async () => {
    mockedAuth.mockResolvedValue(session("EMPLOYEE") as never);
    const res = await GET();
    expect(res.status).toBe(403);
  });
});
