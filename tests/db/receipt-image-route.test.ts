import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { NextRequest } from "next/server";
import { PrismaClient, ReceiptSource } from "@prisma/client";
import { defaultEntityId } from "@/lib/dimensions";

vi.mock("@/auth", () => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

import { auth } from "@/auth";
import { GET } from "@/app/api/receipts/[id]/image/route";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();

let tmpDir: string;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "receipt-image-route-test-"));
});

afterAll(async () => {
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  await db.$disconnect();
});

async function mkUser(tag: string) {
  return db.user.create({
    data: {
      entraOid: `rir-${tag}-${Date.now()}-${Math.random()}`,
      email: `rir-${tag}-${Date.now()}-${Math.random()}@rir.test`,
      displayName: tag,
    },
  });
}

function req() {
  return new NextRequest("http://localhost:3000/api/receipts/x/image");
}

// Plan 16 Task 2: the security-relevant part of the .txt path (never text/html, always
// nosniff), alongside a same-route regression check for the existing image-serving branch
// so a future edit here can't accidentally change content-type on real images (nosniff itself
// is asserted on both branches — Plan 23 batch 7 L5 added it to the image branch too).
describe("GET /api/receipts/[id]/image", () => {
  it(".txt receipt -> text/plain; charset=utf-8 with X-Content-Type-Options: nosniff", async () => {
    const user = await mkUser("txt");
    mockedAuth.mockResolvedValue({ user: { id: user.id, role: "EMPLOYEE" } } as never);

    const imagePath = path.join(tmpDir, `${crypto.randomUUID()}.txt`);
    fs.writeFileSync(imagePath, "DogPatch Bakehouse\nTotal 5.46", "utf-8");
    const receipt = await db.receipt.create({
      data: { ownerId: user.id, imagePath, source: ReceiptSource.EMAIL, entityId: await defaultEntityId() },
    });

    const res = await GET(req(), { params: Promise.resolve({ id: receipt.id }) });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(await res.text()).toContain("DogPatch Bakehouse");
  });

  it(".png receipt -> image/png, with X-Content-Type-Options: nosniff (L5 regression check)", async () => {
    const user = await mkUser("png");
    mockedAuth.mockResolvedValue({ user: { id: user.id, role: "EMPLOYEE" } } as never);

    const imagePath = path.join(tmpDir, `${crypto.randomUUID()}.png`);
    fs.writeFileSync(
      imagePath,
      Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")
    );
    const receipt = await db.receipt.create({
      data: { ownerId: user.id, imagePath, source: ReceiptSource.WEB, entityId: await defaultEntityId() },
    });

    const res = await GET(req(), { params: Promise.resolve({ id: receipt.id }) });

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    // L5 (Plan 23 batch 7): nosniff is intentionally set on every image response, not just
    // the .txt branch above — see src/app/api/receipts/[id]/image/route.ts.
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });

  it("unauthorized viewer gets a 404 (existence-hiding), not a leaked .txt body", async () => {
    const owner = await mkUser("txtowner");
    const stranger = await mkUser("stranger");
    mockedAuth.mockResolvedValue({ user: { id: stranger.id, role: "EMPLOYEE" } } as never);

    const imagePath = path.join(tmpDir, `${crypto.randomUUID()}.txt`);
    fs.writeFileSync(imagePath, "secret receipt text", "utf-8");
    const receipt = await db.receipt.create({
      data: { ownerId: owner.id, imagePath, source: ReceiptSource.EMAIL, entityId: await defaultEntityId() },
    });

    const res = await GET(req(), { params: Promise.resolve({ id: receipt.id }) });
    expect(res.status).toBe(404);
  });
});
