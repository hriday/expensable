import { describe, it, expect, vi, afterEach, afterAll } from "vitest";
import { PrismaClient, ReceiptSource } from "@prisma/client";
import { getCadRate, applyFxToReceipt } from "@/lib/fx";
import { defaultEntityId } from "@/lib/dimensions";

const db = new PrismaClient();
afterAll(() => db.$disconnect());
afterEach(() => vi.unstubAllGlobals());

function stubRate(rate: string) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
    ok: true,
    json: async () => ({ quotes: [{ average_midpoint: rate }] }),
  }));
}

describe("fx", () => {
  it("caches a fetched rate and reuses it without a second fetch", async () => {
    process.env.FX_PROVIDER = "oanda"; process.env.OANDA_API_KEY = "t";
    stubRate("1.400000");
    const a = await getCadRate("2026-06-02", "EUR");
    expect(a.rate).toBeCloseTo(1.4);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("should not be called")));
    const b = await getCadRate("2026-06-02", "EUR");
    expect(b.rate).toBeCloseTo(1.4);
  });

  it("applies CAD amounts to receipt and tax rows", async () => {
    process.env.FX_PROVIDER = "oanda"; process.env.OANDA_API_KEY = "t";
    stubRate("1.350000");
    const user = await db.user.create({ data: { entraOid: `fx-${Date.now()}`, email: `fx-${Date.now()}@t.test`, displayName: "FX" } });
    const r = await db.receipt.create({
      data: {
        ownerId: user.id, imagePath: "x.jpg", source: ReceiptSource.WEB, entityId: await defaultEntityId(),
        currency: "USD", total: "100.00", purchaseDate: new Date("2026-06-03"),
        taxes: { create: [{ type: "US_SALES_TAX", amount: "8.00" }] },
      },
    });
    await applyFxToReceipt(r.id);
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { taxes: true } });
    expect(Number(updated.homeAmount)).toBeCloseTo(135.0);
    expect(updated.fxProvider).toBe("oanda");
    expect(Number(updated.taxes[0].homeAmount)).toBeCloseTo(10.8);
  });

  // Plan 16 Task 4: applyFxToReceipt iterates `receipt.taxes` (an unfiltered Prisma include)
  // and updates every row's homeAmount uniformly — verifying here (rather than special-casing
  // inferred rows in fx.ts) that an `inferred: true` row is treated exactly like a
  // receipt-printed one.
  it("applies CAD homeAmount to an inferred tax row exactly like an extracted one", async () => {
    process.env.FX_PROVIDER = "oanda"; process.env.OANDA_API_KEY = "t";
    stubRate("1.350000");
    const user = await db.user.create({ data: { entraOid: `fx-inferred-${Date.now()}`, email: `fx-inferred-${Date.now()}@t.test`, displayName: "FX" } });
    const r = await db.receipt.create({
      data: {
        ownerId: user.id, imagePath: "x.jpg", source: ReceiptSource.WEB, entityId: await defaultEntityId(),
        currency: "USD", total: "100.00", purchaseDate: new Date("2026-06-03"), jurisdiction: "AB",
        taxes: { create: [{ type: "GST", amount: "4.76", rate: "0.05", inferred: true }] },
      },
    });
    await applyFxToReceipt(r.id);
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { taxes: true } });
    expect(updated.taxes[0].inferred).toBe(true);
    expect(Number(updated.taxes[0].homeAmount)).toBeCloseTo(4.76 * 1.35);
  });
});
