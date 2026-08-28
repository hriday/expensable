import { describe, it, expect, beforeEach } from "vitest";
import { db } from "@/lib/db";
import { assignBillNo, DEFAULT_BILL_NO_TEMPLATE, ymdCompact } from "@/lib/sage-bill-no";

// Minimal report factory — matches the required non-null columns used by the existing
// tests/db/sage.test.ts fixtures (ExpenseReport only requires name/ownerId/status; status
// defaults to DRAFT so it's passed explicitly here).
async function makeApprovedReport(name: string, ownerId: string) {
  return db.expenseReport.create({ data: { name, status: "APPROVED", ownerId } });
}

describe("assignBillNo", () => {
  let ownerId: string;
  beforeEach(async () => {
    await db.expenseReport.deleteMany({ where: { sageBillDate: ymdCompact(new Date()) } });
    const u = await db.user.create({ data: { email: `bn-${Date.now()}@t.test`, displayName: "BN", role: "EMPLOYEE" } });
    ownerId = u.id;
  });

  it("assigns a templated BILL_NO to a report with none, and is a no-op for one already numbered", async () => {
    const r = await makeApprovedReport("R1", ownerId);
    const billNo = await db.$transaction((tx) => assignBillNo(tx, { id: r.id, sageBillNo: r.sageBillNo }, DEFAULT_BILL_NO_TEMPLATE));
    expect(billNo).toMatch(/^\d{8}-\d{3}-EXP$/);

    const again = await db.$transaction((tx) => assignBillNo(tx, { id: r.id, sageBillNo: billNo }, DEFAULT_BILL_NO_TEMPLATE));
    expect(again).toBe(billNo); // unchanged
  });
});
