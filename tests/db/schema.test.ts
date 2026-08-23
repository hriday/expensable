import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, Role, TaxType, ScanStatus, ReceiptSource } from "@prisma/client";
import { defaultEntityId } from "@/lib/dimensions";

const db = new PrismaClient({
  datasources: { db: { url: process.env.TEST_DATABASE_URL ?? "postgresql://expense:expense@localhost:5433/expense_test" } },
});
afterAll(() => db.$disconnect());

describe("schema", () => {
  it("stores a user with manager, and a receipt with line items and tax components", async () => {
    const manager = await db.user.create({
      data: { entraOid: "oid-mgr", email: "mgr@example.com", displayName: "Manager", role: Role.EMPLOYEE },
    });
    const user = await db.user.create({
      data: { entraOid: "oid-emp", email: "emp@example.com", displayName: "Emp", managerId: manager.id },
    });
    const cat = await db.category.upsert({
      where: { name: "Meals" },
      create: { name: "Meals", description: "Restaurants, coffee, food" },
      update: {},
    });
    const receipt = await db.receipt.create({
      data: {
        ownerId: user.id,
        imagePath: "receipts/x/1.jpg",
        source: ReceiptSource.WEB,
        entityId: await defaultEntityId(),
        scanStatus: ScanStatus.SCANNED,
        merchant: "Tim Hortons",
        jurisdiction: "ON",
        currency: "CAD",
        total: "12.43",
        reason: "Lunch - Hriday and Kenneth",
        categoryId: cat.id,
        lineItems: { create: [{ description: "Sandwich", quantity: 1, amount: "11.00" }] },
        taxes: { create: [{ type: TaxType.HST, amount: "1.43", rate: "0.13", reclaimable: true }] },
      },
      include: { lineItems: true, taxes: true },
    });
    expect(receipt.taxes[0].reclaimable).toBe(true);
    expect((await db.user.findUniqueOrThrow({ where: { id: user.id }, include: { manager: true } })).manager?.email).toBe("mgr@example.com");
  });

  it("enforces unique fx rate per (date, from, to)", async () => {
    const row = { date: new Date("2026-07-01"), fromCurrency: "USD", toCurrency: "CAD", rate: "1.371200", provider: "oanda" };
    await db.fxRate.create({ data: row });
    await expect(db.fxRate.create({ data: row })).rejects.toThrow();
  });
});
