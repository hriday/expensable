import { describe, it, expect, vi, afterEach, afterAll, beforeAll, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { PrismaClient, ReceiptSource } from "@prisma/client";
import { Queue, Worker } from "bullmq";
import { QUEUE_SCAN, connectionOptions, closeQueues } from "@/lib/queue";
import { handleInboundMms } from "@/lib/twilio-inbound";

const db = new PrismaClient();

let tmpDir: string;
const origReceiptsDir = process.env.RECEIPTS_DIR;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "twilio-inbound-test-"));
  process.env.RECEIPTS_DIR = tmpDir;
  process.env.TWILIO_ACCOUNT_SID = "test-sid";
  process.env.TWILIO_AUTH_TOKEN = "test-token";
});

afterEach(() => vi.unstubAllGlobals());

// F1 fix (deploy-flexibility final review): tests below (e.g. "retries once after a network
// error", "accepts what it can...") enqueue a scan job but don't drain it, which would
// otherwise leave a stale job sitting in the shared `scan-receipt` Redis queue for a later
// test's drainOneScanJob() to pop instead of its own just-enqueued job (drainOneScanJob grabs
// whatever's first, FIFO) - a cross-test/cross-file ID-mismatch flake. Obliterating before
// every test guarantees each drainOneScanJob() call only ever sees jobs that test itself
// enqueued.
beforeEach(async () => {
  const q = new Queue(QUEUE_SCAN, { connection: connectionOptions() });
  await q.obliterate({ force: true });
  await q.close();
});

afterAll(async () => {
  process.env.RECEIPTS_DIR = origReceiptsDir;
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  await db.$disconnect();

  const q = new Queue(QUEUE_SCAN, { connection: connectionOptions() });
  await q.obliterate({ force: true });
  await q.close();
  await closeQueues();
});

const FIXTURE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

async function mkVerifiedUser(tag: string, phone: string) {
  return db.user.create({
    data: {
      email: `${tag}-${Date.now()}-${Math.random()}@ti.test`,
      displayName: tag,
      phone,
      phoneVerifiedAt: new Date(),
    },
  });
}

function stubMediaFetch(bytes: Buffer) {
  const fetchSpy = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) });
  vi.stubGlobal("fetch", fetchSpy);
  return fetchSpy;
}

async function drainOneScanJob(): Promise<string | null> {
  return new Promise((resolve) => {
    const worker = new Worker(
      QUEUE_SCAN,
      async (job) => {
        resolve(job.data.receiptId);
        await worker.close();
      },
      { connection: connectionOptions() }
    );
    setTimeout(() => resolve(null), 2000);
  });
}

describe("handleInboundMms", () => {
  it("replies with a registration prompt for an unknown number and audits nothing", async () => {
    const result = await handleInboundMms({ From: "+19995550000", NumMedia: "0" });
    expect(result.reply).toMatch(/isn't registered/);

    const audit = await db.auditLog.findFirst({ where: { action: { startsWith: "inbound_sms." }, detail: { path: ["from"], equals: "+19995550000" } } });
    expect(audit).toBeNull();
  });

  it("asks for an attachment when NumMedia is 0", async () => {
    const user = await mkVerifiedUser("nomedia", "+14165550001");
    const result = await handleInboundMms({ From: user.phone!, NumMedia: "0" });
    expect(result.reply).toMatch(/photo|attach/i);
  });

  it("creates an SMS receipt, enqueues a scan, and audits inbound_sms.accepted for a valid image", async () => {
    const user = await mkVerifiedUser("accept", "+14165550002");
    const fetchSpy = stubMediaFetch(FIXTURE_PNG);

    const result = await handleInboundMms({
      From: user.phone!,
      NumMedia: "1",
      MediaUrl0: "https://api.twilio.com/media/abc123",
      MediaContentType0: "image/png",
    });

    expect(result.reply).toMatch(/1 receipt/);
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://api.twilio.com/media/abc123",
      expect.objectContaining({ headers: { Authorization: `Basic ${Buffer.from("test-sid:test-token").toString("base64")}` } })
    );

    const receipt = await db.receipt.findFirstOrThrow({ where: { ownerId: user.id } });
    expect(receipt.source).toBe(ReceiptSource.SMS);
    expect(fs.existsSync(receipt.imagePath)).toBe(true);

    const receiptId = await drainOneScanJob();
    expect(receiptId).toBe(receipt.id);

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_sms.accepted" } });
    expect(audit).not.toBeNull();
    expect(audit!.detail).toMatchObject({ from: user.phone, count: 1 });
  });

  it("replies with a polite failure and audits inbound_sms.rejected for an unsupported attachment", async () => {
    const user = await mkVerifiedUser("reject", "+14165550003");
    stubMediaFetch(FIXTURE_PNG);

    const result = await handleInboundMms({
      From: user.phone!,
      NumMedia: "1",
      MediaUrl0: "https://api.twilio.com/media/def456",
      MediaContentType0: "application/zip",
    });

    expect(result.reply).toMatch(/couldn't process/i);

    const receipt = await db.receipt.findFirst({ where: { ownerId: user.id } });
    expect(receipt).toBeNull();

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_sms.rejected" } });
    expect(audit).not.toBeNull();
    expect(audit!.detail).toMatchObject({ from: user.phone });
    expect((audit!.detail as { reason: string }).reason).toMatch(/unsupported/);
  });

  it("replies with a polite failure and audits inbound_sms.rejected for an oversized attachment", async () => {
    const user = await mkVerifiedUser("oversized", "+14165550004");
    const big = Buffer.alloc(16 * 1024 * 1024, 1);
    stubMediaFetch(big);

    const result = await handleInboundMms({
      From: user.phone!,
      NumMedia: "1",
      MediaUrl0: "https://api.twilio.com/media/ghi789",
      MediaContentType0: "image/png",
    });

    expect(result.reply).toMatch(/couldn't process/i);

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_sms.rejected" } });
    expect(audit).not.toBeNull();
    expect((audit!.detail as { reason: string }).reason).toMatch(/too large/);
  });

  it("retries once after a network error and succeeds on the second attempt", async () => {
    const user = await mkVerifiedUser("retry", "+14165550008");
    const fetchSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error("network error"))
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => FIXTURE_PNG.buffer.slice(FIXTURE_PNG.byteOffset, FIXTURE_PNG.byteOffset + FIXTURE_PNG.byteLength) });
    vi.stubGlobal("fetch", fetchSpy);

    const result = await handleInboundMms({
      From: user.phone!,
      NumMedia: "1",
      MediaUrl0: "https://api.twilio.com/media/flaky",
      MediaContentType0: "image/png",
    });

    expect(result.reply).toMatch(/1 receipt/);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const receipt = await db.receipt.findFirstOrThrow({ where: { ownerId: user.id } });
    expect(receipt.source).toBe(ReceiptSource.SMS);
  });

  it("refuses to fetch a MediaUrl that isn't a twilio.com https host and counts it as a failure", async () => {
    const user = await mkVerifiedUser("ssrf", "+14165550006");
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => FIXTURE_PNG.buffer.slice(FIXTURE_PNG.byteOffset, FIXTURE_PNG.byteOffset + FIXTURE_PNG.byteLength),
    });
    vi.stubGlobal("fetch", fetchSpy);

    const result = await handleInboundMms({
      From: user.phone!,
      NumMedia: "1",
      MediaUrl0: "http://169.254.169.254/latest/meta-data/",
      MediaContentType0: "image/png",
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.reply).toMatch(/couldn't process/i);

    const receipt = await db.receipt.findFirst({ where: { ownerId: user.id } });
    expect(receipt).toBeNull();

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_sms.rejected" } });
    expect(audit).not.toBeNull();
    expect((audit!.detail as { reason: string }).reason).toMatch(/invalid media host/);
  });

  it("refuses an https non-twilio.com host lookalike without fetching it", async () => {
    const user = await mkVerifiedUser("ssrf2", "+14165550007");
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => FIXTURE_PNG.buffer.slice(FIXTURE_PNG.byteOffset, FIXTURE_PNG.byteOffset + FIXTURE_PNG.byteLength),
    });
    vi.stubGlobal("fetch", fetchSpy);

    const result = await handleInboundMms({
      From: user.phone!,
      NumMedia: "1",
      MediaUrl0: "https://api.twilio.com.evil.example/media/abc",
      MediaContentType0: "image/png",
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.reply).toMatch(/couldn't process/i);
  });

  it("accepts what it can and notes the rest when some attachments fail", async () => {
    const user = await mkVerifiedUser("mixed", "+14165550005");
    const fetchSpy = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes("good")) {
        return { ok: true, arrayBuffer: async () => FIXTURE_PNG.buffer.slice(FIXTURE_PNG.byteOffset, FIXTURE_PNG.byteOffset + FIXTURE_PNG.byteLength) };
      }
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(4) };
    });
    vi.stubGlobal("fetch", fetchSpy);

    const result = await handleInboundMms({
      From: user.phone!,
      NumMedia: "2",
      MediaUrl0: "https://api.twilio.com/media/good",
      MediaContentType0: "image/png",
      MediaUrl1: "https://api.twilio.com/media/bad",
      MediaContentType1: "application/zip",
    });

    expect(result.reply).toMatch(/1 receipt/);
    expect(result.reply).toMatch(/1.*couldn't be processed/i);

    const receipts = await db.receipt.findMany({ where: { ownerId: user.id } });
    expect(receipts).toHaveLength(1);

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "inbound_sms.accepted" } });
    expect(audit).not.toBeNull();
    expect(audit!.detail).toMatchObject({ count: 1, failed: 1 });
  });
});
