import { describe, it, expect, afterAll, beforeAll, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { NextRequest } from "next/server";
import { PrismaClient, ScanStatus, ReceiptSource } from "@prisma/client";
import { Queue } from "bullmq";
import { QUEUE_SCAN, connectionOptions, closeQueues } from "@/lib/queue";
import { createReceiptFromUpload, canAccessReceipt } from "@/lib/receipt-files";
import { tripLabel } from "@/lib/trip-label";
import { defaultEntityId } from "@/lib/dimensions";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

import { auth } from "@/auth";
import { GET as receiptsGET, POST as receiptsPOST } from "@/app/api/receipts/route";
import { checkRateLimit, closeRateLimiter } from "@/lib/rate-limit";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();

let tmpDir: string;
const origReceiptsDir = process.env.RECEIPTS_DIR;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "receipts-db-test-"));
  process.env.RECEIPTS_DIR = tmpDir;
});

afterAll(async () => {
  process.env.RECEIPTS_DIR = origReceiptsDir;
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  await db.$disconnect();

  // Drain the scan queue so no stray jobs from this suite leak into later
  // suites that share the same Redis instance.
  const q = new Queue(QUEUE_SCAN, { connection: connectionOptions() });
  await q.obliterate({ force: true });
  await q.close();
  await closeQueues();
  await closeRateLimiter();
});

const FIXTURE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

async function mkUser(tag: string) {
  return db.user.create({
    data: { entraOid: `ru-${tag}-${Math.random()}`, email: `${tag}-${Date.now()}-${Math.random()}@ru.test`, displayName: tag },
  });
}

describe("createReceiptFromUpload", () => {
  it("creates a PENDING receipt row, stores the file, and enqueues a scan job", async () => {
    const user = await mkUser("owner");
    const receipt = await createReceiptFromUpload(user.id, {
      name: "receipt.png",
      type: "image/png",
      bytes: FIXTURE_PNG,
    });

    expect(receipt.ownerId).toBe(user.id);
    expect(receipt.scanStatus).toBe(ScanStatus.PENDING);
    expect(receipt.source).toBe("WEB");
    expect(receipt.imagePath.startsWith(tmpDir)).toBe(true);
    expect(fs.existsSync(receipt.imagePath)).toBe(true);

    const row = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(row.imagePath).toBe(receipt.imagePath);
    expect(row.scanStatus).toBe(ScanStatus.PENDING);
  });
});

// H9: paid-scan cost cap. The hourly bucket is primed directly via checkRateLimit (same key
// format the route uses — see the RECEIPTS_HOURLY_LIMIT comment in
// src/app/api/receipts/route.ts) rather than by actually POSTing the limit's worth of
// uploads, since only the 21st call's response matters here.
describe("POST /api/receipts — rate limit (H9)", () => {
  it("returns 429 with a Retry-After header once the hourly cap is exhausted", async () => {
    const user = await mkUser("ratelimited");
    mockedAuth.mockResolvedValue({ user: { id: user.id } } as never);

    for (let i = 0; i < 20; i++) {
      await checkRateLimit(`receipts-upload:hourly:${user.id}`, 20, 3600);
    }

    const formData = new FormData();
    formData.set("file", new File([FIXTURE_PNG], "r.png", { type: "image/png" }));
    const req = new NextRequest("http://localhost:3000/api/receipts", {
      method: "POST",
      body: formData,
      headers: { Origin: "http://localhost:3000" },
    });

    const res = await receiptsPOST(req);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    const body = await res.json();
    expect(body.error).toMatch(/rate limit/);

    // no receipt was created by the blocked call
    const receipts = await db.receipt.findMany({ where: { ownerId: user.id } });
    expect(receipts).toHaveLength(0);
  });
});

describe("canAccessReceipt", () => {
  it("allows the owner", () => {
    expect(canAccessReceipt("u1", { id: "u1", role: "EMPLOYEE" })).toBe(true);
  });

  it("denies a non-owner EMPLOYEE", () => {
    expect(canAccessReceipt("u1", { id: "u2", role: "EMPLOYEE" })).toBe(false);
  });

  it("allows FINANCE and ADMIN regardless of ownership", () => {
    expect(canAccessReceipt("u1", { id: "u2", role: "FINANCE" })).toBe(true);
    expect(canAccessReceipt("u1", { id: "u2", role: "ADMIN" })).toBe(true);
  });

  it("does NOT grant AUDITOR a blanket read - that would let it read anyone's DRAFT/unfiled receipt via a raw UUID; see canAccessReceiptAsAuditor for the correctly report-status-scoped grant", () => {
    expect(canAccessReceipt("u1", { id: "u2", role: "AUDITOR" })).toBe(false);
  });
});

// Plan 22 Task 5: /api/receipts GET must ship a pre-computed `tripLabel` string for a
// receipt on a trip, and must NOT leak the raw `trip` object (and with it the owner's
// email) into the JSON.
describe("GET /api/receipts — tripLabel shaping", () => {
  it("returns the exact tripLabel string and no `trip` key", async () => {
    const user = await mkUser("triplabel");
    const entityId = await defaultEntityId();
    const trip = await db.trip.create({
      data: { name: "scale", ownerId: user.id, startDate: new Date("2026-01-05T00:00:00Z") },
    });
    const receipt = await db.receipt.create({
      data: {
        ownerId: user.id,
        entityId,
        tripId: trip.id,
        imagePath: "/nonexistent.jpg",
        source: ReceiptSource.WEB,
        merchant: "Test merchant",
      },
    });

    mockedAuth.mockResolvedValue({ user: { id: user.id } } as never);
    const res = await receiptsGET(new NextRequest("http://localhost:3000/api/receipts"));
    expect(res.status).toBe(200);
    const body = await res.json();

    const row = body.receipts.find((r: { id: string }) => r.id === receipt.id);
    expect(row).toBeDefined();
    expect(row.tripId).toBe(trip.id);
    expect(row.tripLabel).toBe(tripLabel(trip, { email: user.email }));
    expect(row.trip).toBeUndefined();
  });
});
