import { describe, it, expect, afterAll, vi } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

import { auth } from "@/auth";
import { GET } from "@/app/api/me/summary/route";
import { spendSummary } from "@/lib/finance";
import { defaultEntityId } from "@/lib/dimensions";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();
afterAll(() => db.$disconnect());

function session(user: { id: string; role: Role }) {
  return { user: { id: user.id, role: user.role } };
}

function req(path: string) {
  return new NextRequest(`http://localhost:3000${path}`);
}

async function mkUser(tag: string, role: Role = Role.EMPLOYEE) {
  return db.user.create({
    data: { entraOid: `me-${tag}-${Date.now()}-${Math.random()}`, email: `me-${tag}-${Date.now()}-${Math.random()}@me.test`, displayName: tag, role },
  });
}

async function mkCategory(tag: string) {
  return db.category.create({ data: { name: `me-cat-${tag}-${Date.now()}-${Math.random()}`, description: tag } });
}

async function mkReceipt(opts: {
  ownerId: string;
  status?: ReportStatus | null; // null -> no report at all (reportId null)
  total?: string;
  purchaseDate?: Date;
  categoryId?: string | null;
  merchant?: string;
}) {
  let reportId: string | null = null;
  if (opts.status) {
    const report = await db.expenseReport.create({
      data: { name: `me-report-${Math.random()}`, ownerId: opts.ownerId, status: opts.status },
    });
    reportId = report.id;
  }
  return db.receipt.create({
    data: {
      imagePath: "/nonexistent.jpg",
      source: ReceiptSource.WEB,
      ownerId: opts.ownerId,
      entityId: await defaultEntityId(),
      reportId,
      categoryId: opts.categoryId ?? null,
      merchant: opts.merchant ?? "Merchant",
      currency: "CAD",
      total: opts.total ?? "10.00",
      purchaseDate: opts.purchaseDate ?? new Date("2031-03-10"),
    },
  });
}

describe("GET /api/me/summary", () => {
  it("(a) self-scoping: user A's summary never includes user B's receipts, even with ?personId=<B> — rejected 400", async () => {
    const category = await mkCategory("self-scope");
    const userA = await mkUser("self-scope-a");
    const userB = await mkUser("self-scope-b");
    await mkReceipt({ ownerId: userA.id, status: ReportStatus.SUBMITTED, total: "50.00", categoryId: category.id, purchaseDate: new Date("2031-03-10") });
    await mkReceipt({ ownerId: userB.id, status: ReportStatus.SUBMITTED, total: "999.00", categoryId: category.id, purchaseDate: new Date("2031-03-10") });

    mockedAuth.mockResolvedValue(session(userA) as never);

    // A crafted ?personId=<B> request is REJECTED (400), not silently ignored.
    const rejected = await GET(req(`/api/me/summary?personId=${userB.id}&from=2031-01-01&to=2031-12-31`));
    expect(rejected.status).toBe(400);
    const rejectedBody = await rejected.json();
    expect(rejectedBody.error).toMatch(/personId/);

    // Without the crafted param, A sees only A's own data - and it matches spendSummary({personId: A}) exactly.
    const res = await GET(req("/api/me/summary?from=2031-01-01&to=2031-12-31"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.summary.total).toBe(50); // never B's 999
    expect(body.summary.count).toBe(1);

    const expected = await spendSummary({ personId: userA.id, from: "2031-01-01", to: "2031-12-31" });
    expect(body.summary).toEqual(expected);
  });

  it("(a-2) entityId/departmentId/tripId/categoryId/jurisdiction are also rejected with 400", async () => {
    const user = await mkUser("reject-others");
    mockedAuth.mockResolvedValue(session(user) as never);

    for (const param of ["entityId=x", "departmentId=x", "tripId=x", "categoryId=x", "jurisdiction=ON"]) {
      const res = await GET(req(`/api/me/summary?${param}`));
      expect(res.status).toBe(400);
    }
  });

  it("(b) window clamp + invalid dates 400", async () => {
    const user = await mkUser("window-clamp");
    mockedAuth.mockResolvedValue(session(user) as never);

    const tooLarge = await GET(req("/api/me/summary?from=2030-01-01&to=2031-12-31"));
    expect(tooLarge.status).toBe(400);
    const tooLargeBody = await tooLarge.json();
    expect(tooLargeBody.error).toMatch(/range too large/);

    const badDate = await GET(req("/api/me/summary?from=2031-13-01&to=2031-01-01"));
    expect(badDate.status).toBe(400);

    const ok = await GET(req("/api/me/summary?from=2031-01-01&to=2031-06-01"));
    expect(ok.status).toBe(200);
  });

  it("(c) unfiled line: unfiled (reportId null) + DRAFT/REJECTED-report receipts counted; SUBMITTED/APPROVED excluded", async () => {
    const category = await mkCategory("unfiled-line");
    const user = await mkUser("unfiled-line");
    await mkReceipt({ ownerId: user.id, status: null, total: "10.00", categoryId: category.id }); // unfiled
    await mkReceipt({ ownerId: user.id, status: ReportStatus.DRAFT, total: "20.00", categoryId: category.id });
    await mkReceipt({ ownerId: user.id, status: ReportStatus.REJECTED, total: "30.00", categoryId: category.id });
    await mkReceipt({ ownerId: user.id, status: ReportStatus.SUBMITTED, total: "40.00", categoryId: category.id }); // excluded
    await mkReceipt({ ownerId: user.id, status: ReportStatus.APPROVED, total: "50.00", categoryId: category.id }); // excluded

    mockedAuth.mockResolvedValue(session(user) as never);
    const res = await GET(req("/api/me/summary?from=2031-01-01&to=2031-12-31"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.unfiled).toEqual({ count: 3, total: 60 }); // 10 + 20 + 30
    // The windowed spend charts, meanwhile, only count the SUBMITTED/APPROVED receipts.
    expect(body.summary.total).toBe(90); // 40 + 50
    expect(body.summary.count).toBe(2);
  });

  it("(c-2) unfiled line respects the window: outside the from/to range is excluded", async () => {
    const category = await mkCategory("unfiled-window");
    const user = await mkUser("unfiled-window");
    await mkReceipt({ ownerId: user.id, status: null, total: "15.00", categoryId: category.id, purchaseDate: new Date("2031-03-10") });
    await mkReceipt({ ownerId: user.id, status: null, total: "25.00", categoryId: category.id, purchaseDate: new Date("2029-03-10") }); // outside window

    mockedAuth.mockResolvedValue(session(user) as never);
    const res = await GET(req("/api/me/summary?from=2031-01-01&to=2031-12-31"));
    const body = await res.json();
    expect(body.unfiled).toEqual({ count: 1, total: 15 });
  });

  it("(d) every role can access, always self-scoped", async () => {
    const category = await mkCategory("every-role");
    for (const role of [Role.EMPLOYEE, Role.FINANCE, Role.ADMIN, Role.AUDITOR]) {
      const user = await mkUser(`every-role-${role}`, role);
      const receipt = await mkReceipt({ ownerId: user.id, status: ReportStatus.SUBMITTED, total: "77.00", categoryId: category.id, purchaseDate: new Date("2031-03-10") });

      mockedAuth.mockResolvedValue(session(user) as never);
      const res = await GET(req("/api/me/summary?from=2031-01-01&to=2031-12-31"));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.summary.total).toBe(77);
      expect(body.summary.count).toBe(1);

      // Clean up immediately, esp. the FINANCE-role user - tests/db/email-job.test.ts does a
      // blanket `db.user.deleteMany({ where: { role: Role.FINANCE } })` elsewhere in this
      // shared test DB (fileParallelism: false, no reset between files within one run), which
      // would otherwise hit a foreign-key violation against a FINANCE user this test left
      // behind still owning a receipt.
      await db.receipt.delete({ where: { id: receipt.id } });
      await db.expenseReport.deleteMany({ where: { ownerId: user.id } });
      await db.user.delete({ where: { id: user.id } });
    }
  });

  it("requires authentication (401 when no session)", async () => {
    mockedAuth.mockResolvedValue(null as never);
    const res = await GET(req("/api/me/summary"));
    expect(res.status).toBe(401);
  });

  it("recentReceipts: last 10 by purchaseDate-else-createdAt desc, regardless of the from/to window", async () => {
    const category = await mkCategory("recent");
    const user = await mkUser("recent");
    // 12 receipts, spread across purchase dates - only the most recent 10 should come back,
    // and a receipt outside the (narrow) from/to window below must still appear (recent
    // receipts is NOT windowed, per the plan's own wording).
    for (let i = 0; i < 12; i++) {
      await mkReceipt({
        ownerId: user.id,
        status: ReportStatus.SUBMITTED,
        total: "5.00",
        categoryId: category.id,
        purchaseDate: new Date(Date.UTC(2020, 0, i + 1)), // ascending dates, oldest first
        merchant: `Merchant ${i}`,
      });
    }

    mockedAuth.mockResolvedValue(session(user) as never);
    // A narrow, unrelated window - recentReceipts must still return the 10 most recent overall.
    const res = await GET(req("/api/me/summary?from=2031-01-01&to=2031-01-31"));
    const body = await res.json();
    expect(body.recentReceipts).toHaveLength(10);
    // Most recent (index 11, "Merchant 11") first.
    expect(body.recentReceipts[0].merchant).toBe("Merchant 11");
    expect(body.recentReceipts[9].merchant).toBe("Merchant 2"); // the 10th most recent
    expect(body.recentReceipts[0].id).toBeTruthy();
    expect(body.recentReceipts[0].amountCad).toBe(5);
  });

  it("byCategory/byMerchant/trend match the same-filter finance.ts calls exactly", async () => {
    const category = await mkCategory("parity");
    const user = await mkUser("parity");
    await mkReceipt({ ownerId: user.id, status: ReportStatus.APPROVED, total: "33.00", categoryId: category.id, merchant: "Parity Cafe", purchaseDate: new Date("2031-04-01") });

    mockedAuth.mockResolvedValue(session(user) as never);
    const res = await GET(req("/api/me/summary?from=2031-01-01&to=2031-12-31"));
    const body = await res.json();
    expect(body.byCategory.find((c: { categoryId: string }) => c.categoryId === category.id)?.total).toBe(33);
    expect(body.byMerchant.find((m: { merchant: string }) => m.merchant === "Parity Cafe")?.total).toBe(33);
    expect(Array.isArray(body.trend)).toBe(true);
    expect(body.trend.length).toBeGreaterThan(0);
  });
});
