import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, ScanStatus } from "@prisma/client";
import { updateReceipt } from "@/lib/receipts";
import { createTrip } from "@/lib/trips";
import { defaultEntityId } from "@/lib/dimensions";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string) {
  return db.user.create({
    data: {
      entraOid: `re-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@re.test`,
      displayName: tag,
    },
  });
}

async function mkReceipt(ownerId: string, overrides: Record<string, unknown> = {}) {
  return db.receipt.create({
    data: { ownerId, imagePath: "/nonexistent.jpg", source: ReceiptSource.WEB, entityId: await defaultEntityId(), ...overrides },
  });
}

describe("updateReceipt", () => {
  it("lets the owner edit merchant + reason and writes a receipt.edit audit row", async () => {
    const owner = await mkUser("owner1");
    const receipt = await mkReceipt(owner.id);

    const updated = await updateReceipt(owner.id, receipt.id, {
      merchant: "New Merchant Inc.",
      reason: "Client dinner",
    });

    expect(updated.merchant).toBe("New Merchant Inc.");
    expect(updated.reason).toBe("Client dinner");

    const audit = await db.auditLog.findFirst({
      where: { targetType: "Receipt", targetId: receipt.id, action: "receipt.edit" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.actorId).toBe(owner.id);
    expect((audit?.detail as { changed: string[] })?.changed).toEqual(
      expect.arrayContaining(["merchant", "reason"])
    );
  });

  it("rejects edits from a non-owner", async () => {
    const owner = await mkUser("owner2");
    const other = await mkUser("other2");
    const receipt = await mkReceipt(owner.id);

    await expect(
      updateReceipt(other.id, receipt.id, { merchant: "Hacked" })
    ).rejects.toThrow(/not allowed/);
  });

  it("blocks edits when the receipt's report has been submitted", async () => {
    const owner = await mkUser("owner3");
    const report = await db.expenseReport.create({
      data: { name: "July", ownerId: owner.id, status: ReportStatus.SUBMITTED },
    });
    const receipt = await mkReceipt(owner.id, { reportId: report.id });

    await expect(
      updateReceipt(owner.id, receipt.id, { merchant: "Nope" })
    ).rejects.toThrow(/locked/);
  });

  it("recomputes reclaimability and tax warnings on tax replace", async () => {
    const owner = await mkUser("owner4");
    const receipt = await mkReceipt(owner.id, {
      currency: "CAD",
      jurisdiction: "ON",
      total: "113.00",
    });

    const updated = await updateReceipt(owner.id, receipt.id, {
      taxes: [
        { type: "HST", amount: 13 },
        { type: "PST", amount: 5 },
      ],
    });

    const taxes = await db.receiptTax.findMany({ where: { receiptId: receipt.id } });
    const hst = taxes.find((t) => t.type === "HST");
    const pst = taxes.find((t) => t.type === "PST");
    expect(hst?.reclaimable).toBe(true);
    expect(pst).toBeTruthy();

    expect(Array.isArray(updated.taxWarnings)).toBe(true);
    expect((updated.taxWarnings as string[]).some((w) => /PST/.test(w))).toBe(true);
  });

  // Plan 16 Task 4: "manual edits never auto-infer" + "rows written through the editor are
  // inferred: false" (a human confirmed/changed them) — the moment a user actually edits the
  // tax section, ALL resulting rows are freshly created without an `inferred` field, so the
  // schema's @default(false) applies, even if the row being replaced was itself inferred.
  it("(Plan 16 Task 4) replacing taxes through the editor always writes inferred:false, even over a previously-inferred row", async () => {
    const owner = await mkUser("owner-inferred-replace");
    const receipt = await db.receipt.create({
      data: {
        ownerId: owner.id, imagePath: "/nonexistent.jpg", source: ReceiptSource.WEB, entityId: await defaultEntityId(),
        currency: "CAD", jurisdiction: "AB", total: "10.00",
        taxes: { create: [{ type: "GST", amount: "0.48", rate: "0.05", inferred: true }] },
      },
    });

    await updateReceipt(owner.id, receipt.id, { taxes: [{ type: "GST", amount: 0.5 }] });

    const taxes = await db.receiptTax.findMany({ where: { receiptId: receipt.id } });
    expect(taxes).toHaveLength(1);
    expect(Number(taxes[0].amount)).toBeCloseTo(0.5);
    expect(taxes[0].inferred).toBe(false);
  });

  // The converse: an edit that doesn't touch the tax section at all (patch.taxes undefined)
  // must leave an existing inferred row's flag (and the row itself) completely untouched.
  it("(Plan 16 Task 4) an edit that doesn't touch taxes leaves an existing inferred row's flag untouched", async () => {
    const owner = await mkUser("owner-inferred-untouched");
    const receipt = await db.receipt.create({
      data: {
        ownerId: owner.id, imagePath: "/nonexistent.jpg", source: ReceiptSource.WEB, entityId: await defaultEntityId(),
        currency: "CAD", jurisdiction: "AB", total: "10.00", merchant: "Old Merchant",
        taxes: { create: [{ type: "GST", amount: "0.48", rate: "0.05", inferred: true }] },
      },
    });

    await updateReceipt(owner.id, receipt.id, { merchant: "New Merchant" });

    const taxes = await db.receiptTax.findMany({ where: { receiptId: receipt.id } });
    expect(taxes).toHaveLength(1);
    expect(Number(taxes[0].amount)).toBeCloseTo(0.48);
    expect(taxes[0].inferred).toBe(true);
  });

  // Plan 15 Task 2 (d): tip is a nullable-decimal field like total, and setting/clearing it
  // re-runs the tip-aware sanity check — the Earls AB/GST numbers only reconcile once the
  // tip is on file.
  it("(d) sets a tip, re-running sanity with it: warning present without the tip, clears once tip is set", async () => {
    const owner = await mkUser("owner-tip-d1");
    const receipt = await mkReceipt(owner.id, {
      currency: "CAD",
      jurisdiction: "AB",
      total: "125.68",
      taxes: { create: [{ type: "GST", amount: "4.99" }] },
    });

    // Force a tax-context-changed edit first (jurisdiction re-set to itself, a no-op value
    // change) with no tip on file yet, to establish the pre-tip warning baseline through the
    // same recompute path the tip edit below will exercise (taxWarnings is otherwise only
    // ever set by a real scan, not by receipt creation).
    const withoutTip = await updateReceipt(owner.id, receipt.id, { jurisdiction: "AB" });
    expect(Array.isArray(withoutTip.taxWarnings)).toBe(true);
    expect((withoutTip.taxWarnings as string[]).some((w) => /GST/.test(w))).toBe(true);

    const withTip = await updateReceipt(owner.id, receipt.id, { tip: 20.94 });
    expect(Number(withTip.tip)).toBeCloseTo(20.94);
    expect(withTip.taxWarnings).toBeNull();

    const audit = await db.auditLog.findFirst({
      where: { targetType: "Receipt", targetId: receipt.id, action: "receipt.edit" },
      orderBy: { createdAt: "desc" },
    });
    expect((audit?.detail as { changed: string[] })?.changed).toContain("tip");
  });

  it("(d) clears a previously-set tip back to null, re-running sanity without it", async () => {
    const owner = await mkUser("owner-tip-d2");
    const receipt = await mkReceipt(owner.id, {
      currency: "CAD",
      jurisdiction: "AB",
      total: "125.68",
      tip: "20.94",
      taxes: { create: [{ type: "GST", amount: "4.99" }] },
    });

    const cleared = await updateReceipt(owner.id, receipt.id, { tip: null });
    expect(cleared.tip).toBeNull();
    expect(Array.isArray(cleared.taxWarnings)).toBe(true);
    expect((cleared.taxWarnings as string[]).some((w) => /GST/.test(w))).toBe(true);
  });

  // Plan 22 (personal trips): a receipt may only reference a trip owned by the RECEIPT's
  // owner. This file has no FINANCE-actor edit path (updateReceipt is only ever called here
  // with actorId === the receipt's own owner), so the finance-attaches-their-own-trip
  // scenario can't be additionally exercised through this file's existing fixtures — the
  // guard itself (see src/lib/receipts.ts) compares against receipt.ownerId, never actorId,
  // so it applies identically regardless of who the actor is.
  it("(Plan 22) rejects assigning a trip owned by someone else with /trip not found/; own trip ok", async () => {
    const owner = await mkUser("trip-owner");
    const otherUser = await mkUser("trip-other");
    const receipt = await mkReceipt(owner.id);
    const ownTrip = await createTrip(owner.id, { name: `own-trip-${Date.now()}-${Math.random()}` });
    const othersTrip = await createTrip(otherUser.id, { name: `others-trip-${Date.now()}-${Math.random()}` });

    await expect(updateReceipt(owner.id, receipt.id, { tripId: othersTrip.id })).rejects.toThrow(/trip not found/);

    const updated = await updateReceipt(owner.id, receipt.id, { tripId: ownTrip.id });
    expect(updated.tripId).toBe(ownTrip.id);
  });

  it("applies a manual fx override and recomputes homeAmount", async () => {
    const owner = await mkUser("owner5");
    const receipt = await mkReceipt(owner.id, { currency: "USD", total: "100.00" });

    const updated = await updateReceipt(owner.id, receipt.id, { fxRate: 1.5 });

    expect(updated.fxManual).toBe(true);
    expect(Number(updated.homeAmount)).toBeCloseTo(150.0);

    const audit = await db.auditLog.findFirst({
      where: { targetType: "Receipt", targetId: receipt.id, action: "fx.manual_override" },
    });
    expect(audit).not.toBeNull();
  });

  it("supports the manual-entry path: markScanned flips FAILED to SCANNED", async () => {
    const owner = await mkUser("owner6");
    const receipt = await mkReceipt(owner.id, {
      scanStatus: ScanStatus.FAILED,
      scanError: "could not read image",
    });

    const updated = await updateReceipt(owner.id, receipt.id, {
      markScanned: true,
      merchant: "Manual Corp",
      merchantNormalized: "Manual Corp",
      purchaseDate: "2026-07-01",
      jurisdiction: "ON",
      currency: "CAD",
      total: 50,
      reason: "manual entry, scan failed",
      lineItems: [{ description: "Item", quantity: 1, amount: 50 }],
      taxes: [{ type: "HST", amount: 6.5 }],
    });

    expect(updated.scanStatus).toBe(ScanStatus.SCANNED);
    expect(updated.scanError).toBeNull();
  });

  it("rejects markScanned when merchant/total/currency/purchaseDate are missing", async () => {
    const owner = await mkUser("owner7");
    const receipt = await mkReceipt(owner.id, {
      scanStatus: ScanStatus.FAILED,
      scanError: "could not read image",
    });

    await expect(
      updateReceipt(owner.id, receipt.id, { markScanned: true })
    ).rejects.toThrow(/manual entry requires/);

    const unchanged = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(unchanged.scanStatus).toBe(ScanStatus.FAILED);
  });

  it("accepts markScanned once merchant, a positive total, currency, and purchase date are all present", async () => {
    const owner = await mkUser("owner8");
    const receipt = await mkReceipt(owner.id, {
      scanStatus: ScanStatus.FAILED,
      scanError: "could not read image",
    });

    const updated = await updateReceipt(owner.id, receipt.id, {
      markScanned: true,
      merchant: "Manual Corp",
      currency: "CAD",
      total: 25,
      purchaseDate: "2026-07-02",
    });

    expect(updated.scanStatus).toBe(ScanStatus.SCANNED);
    expect(updated.scanError).toBeNull();
  });

  describe("FX-derived state recomputation", () => {
    it("(a) USD->CAD currency edit clears fx fields and sets homeAmount=total (incl. tax rows)", async () => {
      const owner = await mkUser("fxa");
      const receipt = await mkReceipt(owner.id, {
        currency: "USD",
        total: "100.00",
        fxRate: "1.35",
        fxProvider: "xe",
        fxRateDate: new Date("2026-07-01T00:00:00Z"),
        fxManual: false,
        homeAmount: "135.00",
        taxes: { create: [{ type: "US_SALES_TAX", amount: "10.00", homeAmount: "13.50" }] },
      });

      const updated = await updateReceipt(owner.id, receipt.id, { currency: "CAD" });

      expect(Number(updated.homeAmount)).toBeCloseTo(100.0);
      expect(updated.fxRate).toBeNull();
      expect(updated.fxProvider).toBeNull();
      expect(updated.fxRateDate).toBeNull();
      expect(updated.fxManual).toBe(false);

      const taxes = await db.receiptTax.findMany({ where: { receiptId: receipt.id } });
      expect(taxes).toHaveLength(1);
      expect(Number(taxes[0].homeAmount)).toBeCloseTo(10.0);
    });

    it("(b) total edit on a manual-FX receipt re-applies the stored rate to total and tax rows", async () => {
      const owner = await mkUser("fxb");
      const receipt = await mkReceipt(owner.id, {
        currency: "USD",
        total: "100.00",
        fxRate: "1.5",
        fxProvider: "manual",
        fxManual: true,
        homeAmount: "150.00",
        taxes: { create: [{ type: "US_SALES_TAX", amount: "10.00", homeAmount: "15.00" }] },
      });

      const updated = await updateReceipt(owner.id, receipt.id, { total: 110 });

      expect(Number(updated.homeAmount)).toBeCloseTo(165.0);
      expect(Number(updated.fxRate)).toBeCloseTo(1.5); // stored rate untouched
      expect(updated.fxManual).toBe(true);

      const taxes = await db.receiptTax.findMany({ where: { receiptId: receipt.id } });
      expect(Number(taxes[0].homeAmount)).toBeCloseTo(15.0); // 10.00 * 1.5, unchanged since taxes weren't patched
    });

    it("(c) taxes replace on a foreign auto-FX receipt nulls receipt+tax homeAmounts pending fresh rates", async () => {
      const owner = await mkUser("fxc");
      const receipt = await mkReceipt(owner.id, {
        currency: "USD",
        total: "100.00",
        purchaseDate: new Date("2026-07-01T00:00:00Z"),
        fxRate: "1.35",
        fxProvider: "xe",
        fxManual: false,
        homeAmount: "135.00",
        taxes: { create: [{ type: "US_SALES_TAX", amount: "10.00", homeAmount: "13.50" }] },
      });

      const updated = await updateReceipt(owner.id, receipt.id, {
        taxes: [{ type: "US_SALES_TAX", amount: 12 }],
      });

      // Nulled pending fresh rates; the enqueue side effect (BullMQ) isn't asserted here.
      expect(updated.homeAmount).toBeNull();
      const taxes = await db.receiptTax.findMany({ where: { receiptId: receipt.id } });
      expect(taxes).toHaveLength(1);
      expect(taxes[0].homeAmount).toBeNull();
    });

    it("(d) CAD->foreign edit with null purchaseDate leaves homeAmount null (not stale)", async () => {
      const owner = await mkUser("fxd");
      const receipt = await mkReceipt(owner.id, {
        currency: "CAD",
        total: "100.00",
        purchaseDate: null,
        homeAmount: "100.00",
      });

      const updated = await updateReceipt(owner.id, receipt.id, { currency: "USD" });

      expect(updated.homeAmount).toBeNull();
      expect(updated.purchaseDate).toBeNull();
    });
  });
});
