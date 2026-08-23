import { describe, it, expect, vi, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ScanStatus } from "@prisma/client";
import { Worker } from "bullmq";

vi.mock("@/lib/queue", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/queue")>();
  // Wrap (not replace) enqueueSendNotification so it calls through to the real
  // implementation by default — only the "masks the scan error" test below overrides it
  // with a one-time rejection via mockRejectedValueOnce.
  return { ...actual, enqueueSendNotification: vi.fn(actual.enqueueSendNotification) };
});

import { processScanJob } from "@/jobs/scan-receipt";
import { QUEUE_NOTIFY, connectionOptions, enqueueSendNotification, closeQueues } from "@/lib/queue";
import { defaultEntityId } from "@/lib/dimensions";

const db = new PrismaClient();

afterAll(async () => {
  await db.$disconnect();
  await closeQueues();
});

const EXTRACTION = {
  merchant: "TIM HORTONS #4821", merchantNormalized: "Tim Hortons", purchaseDate: "2026-07-10",
  jurisdiction: "ON", currency: "CAD", total: 12.43, tip: null,
  lineItems: [{ description: "Sandwich", quantity: 1, amount: 11.0 }],
  taxes: [{ type: "HST" as const, amount: 1.43, rate: 0.13, registrationNumber: "123456789 RT0001" }],
  suggestedCategoryName: "Meals", notes: null,
};

async function mkReceipt(source: ReceiptSource = ReceiptSource.WEB) {
  const user = await db.user.create({ data: { entraOid: `scan-${Date.now()}-${Math.random()}`, email: `scan-${Date.now()}-${Math.random()}@t.test`, displayName: "S" } });
  return db.receipt.create({ data: { ownerId: user.id, imagePath: "/nonexistent.jpg", source, entityId: await defaultEntityId() } });
}

// Waits (briefly) for one job to land on send-notification and resolves its receiptId, or
// null if none arrives within the timeout — used both to assert presence and absence.
async function drainOneNotifyJob(timeoutMs = 1500): Promise<string | null> {
  return new Promise((resolve) => {
    const worker = new Worker(
      QUEUE_NOTIFY,
      async (job) => {
        resolve(job.data.receiptId);
        await worker.close();
      },
      { connection: connectionOptions() }
    );
    setTimeout(() => resolve(null), timeoutMs);
  });
}

describe("processScanJob", () => {
  it("persists extraction, reclaimability, category match, and CAD home amounts", async () => {
    await db.category.upsert({ where: { name: "Meals" }, create: { name: "Meals", description: "Food" }, update: {} });
    const r = await mkReceipt();
    await processScanJob(r.id, async () => EXTRACTION);
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { taxes: true, lineItems: true, category: true } });
    expect(updated.scanStatus).toBe(ScanStatus.SCANNED);
    expect(updated.merchantNormalized).toBe("Tim Hortons");
    expect(updated.category?.name).toBe("Meals");
    expect(updated.taxes[0].reclaimable).toBe(true);
    expect(Number(updated.homeAmount)).toBeCloseTo(12.43);
    expect(updated.taxWarnings).toBeNull();
  });

  it("marks FAILED with the error message when the scanner throws", async () => {
    const r = await mkReceipt();
    await expect(processScanJob(r.id, async () => { throw new Error("unreadable image"); })).rejects.toThrow();
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id } });
    expect(updated.scanStatus).toBe(ScanStatus.FAILED);
    expect(updated.scanError).toMatch(/unreadable/);
  });

  it("records tax warnings when amounts are off", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => ({ ...EXTRACTION, taxes: [{ ...EXTRACTION.taxes[0], amount: 5.0 }] }));
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id } });
    expect(Array.isArray(updated.taxWarnings)).toBe(true);
  });

  // Plan 16 Task 1 fix round 1: total is nullable at the extraction layer (a
  // partially-readable receipt can have a real merchant/line items but no determinable
  // total). Receipt.total/homeAmount are already nullable columns — this proves persistence
  // survives a null total end-to-end (no .toFixed-on-null crash) and doesn't fabricate a
  // CAD homeAmount from nothing, even for a CAD receipt, and that no tax warnings fire
  // despite a real Canadian jurisdiction + tax line (nothing to check a null total against).
  it("(fix round 1) persists a null total cleanly: total and homeAmount both null, no tax warnings", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => ({ ...EXTRACTION, total: null }));
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id } });
    expect(updated.scanStatus).toBe(ScanStatus.SCANNED);
    expect(updated.total).toBeNull();
    expect(updated.homeAmount).toBeNull();
    expect(updated.taxWarnings).toBeNull();
  });

  // Plan 16 Task 4 (user request: "when the amount is X and there is no tax info, infer it
  // from location"). (a) is the pinned example from the user's own request; (f) confirms the
  // inferred row is visible end-to-end with rate + inferred:true + correct reclaimability;
  // (g) confirms the "expected GST for AB but none was extracted" sanity warning does NOT
  // fire for a receipt that got inference.
  it("(a)(f)(g) AB, total 10.00, zero extracted taxes -> infers GST 0.48 (inferred:true, rate 0.05, reclaimable), no tax warnings", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => ({ ...EXTRACTION, jurisdiction: "AB", currency: "CAD", total: 10.0, taxes: [] }));
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { taxes: true } });
    expect(updated.scanStatus).toBe(ScanStatus.SCANNED);
    expect(updated.taxes).toHaveLength(1);
    const gst = updated.taxes[0];
    expect(gst.type).toBe("GST");
    expect(Number(gst.amount)).toBeCloseTo(0.48);
    expect(Number(gst.rate)).toBeCloseTo(0.05);
    expect(gst.inferred).toBe(true);
    expect(gst.registrationNumber).toBeNull();
    expect(gst.reclaimable).toBe(true); // GST is always reclaimable, inferred or not
    expect(Number(gst.homeAmount)).toBeCloseTo(0.48); // CAD receipt -> homeAmount === amount
    // (g): no "expected GST for AB but none was extracted" warning — the inferred row
    // satisfies taxSanityWarnings by construction.
    expect(updated.taxWarnings).toBeNull();
  });

  it("(g contrast) the SAME 'expected GST but none was extracted' warning DOES fire when inference does NOT apply (total: 0 — never inferred)", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => ({ ...EXTRACTION, jurisdiction: "AB", currency: "CAD", total: 0, taxes: [] }));
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { taxes: true } });
    expect(updated.taxes).toHaveLength(0); // total 0 -> never inferred (total > 0 required)
    expect(updated.taxWarnings).toEqual(["expected GST for AB but none was extracted"]);
  });

  it("(e) extraction WITH taxes is left untouched — no inference, existing rows persist as inferred:false", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => EXTRACTION); // EXTRACTION already carries an HST line
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { taxes: true } });
    expect(updated.taxes).toHaveLength(1);
    expect(updated.taxes[0].type).toBe("HST");
    expect(Number(updated.taxes[0].amount)).toBeCloseTo(1.43);
    expect(updated.taxes[0].inferred).toBe(false);
    expect(updated.taxes[0].registrationNumber).toBe("123456789 RT0001");
  });

  it("(d) non-Canadian jurisdiction, zero taxes, positive total -> no inference (US/VAT rates aren't derivable from a jurisdiction code)", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => ({ ...EXTRACTION, jurisdiction: "US", currency: "USD", total: 108.0, taxes: [] }));
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { taxes: true } });
    expect(updated.taxes).toHaveLength(0);
    expect(updated.taxWarnings).toBeNull(); // taxSanityWarnings itself is also silent for non-Canadian jurisdictions
  });

  it("a null total never triggers inference, even for a Canadian jurisdiction with zero taxes (Plan 16 Task 1: nothing to back-compute from)", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => ({ ...EXTRACTION, jurisdiction: "AB", total: null, taxes: [] }));
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { taxes: true } });
    expect(updated.taxes).toHaveLength(0);
    expect(updated.taxWarnings).toBeNull(); // taxSanityWarnings is also silent when total is null
  });

  it("BC (two-tax jurisdiction): total 112.00, zero taxes -> infers GST 5.00 + PST 7.00, both inferred:true, reclaimability differs by type", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => ({ ...EXTRACTION, jurisdiction: "BC", currency: "CAD", total: 112.0, taxes: [] }));
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { taxes: true } });
    expect(updated.taxes).toHaveLength(2);
    const gst = updated.taxes.find((t) => t.type === "GST")!;
    const pst = updated.taxes.find((t) => t.type === "PST")!;
    expect(Number(gst.amount)).toBeCloseTo(5.0);
    expect(gst.inferred).toBe(true);
    expect(gst.reclaimable).toBe(true);
    expect(Number(pst.amount)).toBeCloseTo(7.0);
    expect(pst.inferred).toBe(true);
    expect(pst.reclaimable).toBe(false); // PST is never reclaimable, inferred or not
    expect(updated.taxWarnings).toBeNull();
  });

  // Plan 15 Task 2 (b): tip persists from the extraction, and is passed into the tip-aware
  // sanity check (an untipped receipt with the same tax numbers as the AB/GST regression
  // below would warn; tipped, it stays quiet).
  it("(b) persists tip from the extraction", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => ({ ...EXTRACTION, tip: 20.94, total: 125.68, jurisdiction: "AB", taxes: [{ type: "GST" as const, amount: 4.99, rate: 0.05, registrationNumber: null }] }));
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id } });
    expect(Number(updated.tip)).toBeCloseTo(20.94);
    expect(updated.taxWarnings).toBeNull();
  });

  it("(b) leaves tip null when the extraction has none (never a 0-fill)", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => EXTRACTION);
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id } });
    expect(updated.tip).toBeNull();
  });

  // Plan 15 Task 2 (c): defensive normalization — a "Tip" line item is never persisted as a
  // line item; its amount fills `tip` when the model didn't also extract tip explicitly,
  // and is simply dropped (as a duplicate) when it did.
  it("(c) a Tip line item with tip: null moves the amount into tip and drops the line item", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => ({
      ...EXTRACTION,
      tip: null,
      lineItems: [...EXTRACTION.lineItems, { description: "Tip", quantity: 1, amount: 3.5 }],
    }));
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { lineItems: true } });
    expect(Number(updated.tip)).toBeCloseTo(3.5);
    expect(updated.lineItems.map((li) => li.description)).toEqual(["Sandwich"]);
  });

  it("(c) a Tip line item alongside an already-populated tip drops the line item and keeps the extracted tip", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => ({
      ...EXTRACTION,
      tip: 4.0,
      lineItems: [...EXTRACTION.lineItems, { description: "tips", quantity: 1, amount: 3.5 }],
    }));
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { lineItems: true } });
    expect(Number(updated.tip)).toBeCloseTo(4.0); // the extracted tip wins, not the line item's amount
    expect(updated.lineItems.map((li) => li.description)).toEqual(["Sandwich"]);
  });

  it("(c) defensively drops a fabricated 'Subtotal...' placeholder line item regardless of amount", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => ({
      ...EXTRACTION,
      lineItems: [...EXTRACTION.lineItems, { description: "Subtotal (items not itemized)", quantity: 1, amount: 23.3 }],
    }));
    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { lineItems: true } });
    expect(updated.lineItems.map((li) => li.description)).toEqual(["Sandwich"]);
  });

  // Plan 15 Task 2 (f): the "Awesome Thai" live baseline
  // (.superpowers/sdd/2026-08-07-15-receipt-delete-tip/baseline-awsthai.json) — a US
  // receipt with no itemized lines at all (only SUBTOTAL/TAX/SALE TOTAL/TIP printed) and a
  // printed $0.00 tax line. Must persist cleanly: tip stored, both fabricated line items
  // gone (the "Subtotal..." placeholder AND the "Tip" line), zero-amount tax line intact
  // and not itself flagged (non-Canadian jurisdiction — taxSanityWarnings stays quiet
  // regardless of tip).
  it("(f) Awesome Thai fixture: tip stored, no fabricated line items, zero-amount tax line survives, no warnings", async () => {
    const r = await mkReceipt();
    await processScanJob(r.id, async () => ({
      merchant: "AWESOME THAI",
      merchantNormalized: "Awesome Thai",
      purchaseDate: "2026-08-02",
      jurisdiction: "US",
      currency: "USD",
      total: 27.96,
      tip: 4.66,
      lineItems: [
        { description: "Subtotal (items not itemized) - Order #58017827", quantity: 1, amount: 23.3 },
        { description: "Tip", quantity: 1, amount: 4.66 },
      ],
      taxes: [{ type: "US_SALES_TAX" as const, amount: 0, rate: null, registrationNumber: null }],
      suggestedCategoryName: null,
      notes: "No itemized items printed; tip of $4.66 included in $27.96 charged total. Tax printed as $0.00.",
    }));

    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id }, include: { taxes: true, lineItems: true } });
    expect(updated.scanStatus).toBe(ScanStatus.SCANNED);
    expect(Number(updated.tip)).toBeCloseTo(4.66);
    expect(Number(updated.total)).toBeCloseTo(27.96);
    expect(updated.lineItems).toHaveLength(0);
    expect(updated.taxes).toHaveLength(1);
    expect(Number(updated.taxes[0].amount)).toBe(0);
    expect(updated.taxWarnings).toBeNull();
  });

  it("never touches an already-SCANNED receipt (a BullMQ retry must not clobber a completed entry)", async () => {
    const r = await mkReceipt();
    await db.receipt.update({
      where: { id: r.id },
      data: { scanStatus: ScanStatus.SCANNED, merchant: "Manual Corp", total: "42.00" },
    });

    await processScanJob(r.id, async () => EXTRACTION); // would change merchant/total if it ran

    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id } });
    expect(updated.scanStatus).toBe(ScanStatus.SCANNED);
    expect(updated.merchant).toBe("Manual Corp");
    expect(Number(updated.total)).toBeCloseTo(42.0);
  });
});

describe("processScanJob notification wiring", () => {
  it("SMS source, successful scan: enqueues a send-notification job", async () => {
    const r = await mkReceipt(ReceiptSource.SMS);
    await processScanJob(r.id, async () => EXTRACTION);

    const receiptId = await drainOneNotifyJob();
    expect(receiptId).toBe(r.id);
  });

  it("EMAIL source, scanner throws, final attempt: enqueues a send-notification job with the receipt FAILED", async () => {
    const r = await mkReceipt(ReceiptSource.EMAIL);
    await expect(
      processScanJob(r.id, async () => { throw new Error("unreadable image"); }, { attemptsMade: 2, attempts: 3 })
    ).rejects.toThrow(/unreadable image/);

    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id } });
    expect(updated.scanStatus).toBe(ScanStatus.FAILED);

    const receiptId = await drainOneNotifyJob();
    expect(receiptId).toBe(r.id);
  });

  it("EMAIL source, scanner throws, non-final attempt: does NOT enqueue a send-notification job", async () => {
    const r = await mkReceipt(ReceiptSource.EMAIL);
    await expect(
      processScanJob(r.id, async () => { throw new Error("unreadable image"); }, { attemptsMade: 0, attempts: 3 })
    ).rejects.toThrow(/unreadable image/);

    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id } });
    expect(updated.scanStatus).toBe(ScanStatus.FAILED);

    const receiptId = await drainOneNotifyJob();
    expect(receiptId).toBeNull();
  });

  it("WEB source: never enqueues a send-notification job, on success or failure", async () => {
    const success = await mkReceipt(ReceiptSource.WEB);
    await processScanJob(success.id, async () => EXTRACTION);
    expect(await drainOneNotifyJob()).toBeNull();

    const failure = await mkReceipt(ReceiptSource.WEB);
    await expect(
      processScanJob(failure.id, async () => { throw new Error("unreadable image"); }, { attemptsMade: 2, attempts: 3 })
    ).rejects.toThrow(/unreadable image/);
    expect(await drainOneNotifyJob()).toBeNull();
  });

  it("a notify-enqueue failure does not mask the original scan error", async () => {
    vi.mocked(enqueueSendNotification).mockRejectedValueOnce(new Error("redis down"));
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const r = await mkReceipt(ReceiptSource.EMAIL);
    await expect(
      processScanJob(r.id, async () => { throw new Error("boom original scan error"); }, { attemptsMade: 2, attempts: 3 })
    ).rejects.toThrow(/boom original scan error/);

    expect(enqueueSendNotification).toHaveBeenCalledWith(r.id);
    expect(consoleErrorSpy).toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it("a success-path notify-enqueue failure does not flip a committed SCANNED receipt to FAILED and does not reject", async () => {
    vi.mocked(enqueueSendNotification).mockRejectedValueOnce(new Error("redis down"));
    const consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const r = await mkReceipt(ReceiptSource.SMS);
    await expect(processScanJob(r.id, async () => EXTRACTION)).resolves.toBeUndefined();

    const updated = await db.receipt.findUniqueOrThrow({ where: { id: r.id } });
    expect(updated.scanStatus).toBe(ScanStatus.SCANNED);
    expect(enqueueSendNotification).toHaveBeenCalledWith(r.id);
    expect(consoleErrorSpy).toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });
});
