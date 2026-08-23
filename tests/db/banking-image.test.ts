import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { PrismaClient } from "@prisma/client";
import { storeChequeUpload, recordChequeUpload } from "@/lib/banking";
import { isEncryptedBlob } from "@/lib/crypto";

vi.mock("@/auth", () => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));
import { auth } from "@/auth";
import { GET as imageGET } from "@/app/api/profile/banking/image/route";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();

let tmpDir: string;
const origBankingDir = process.env.BANKING_DIR;
const origKey = process.env.APP_ENCRYPTION_KEY;

const FIXTURE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "banking-img-test-"));
  process.env.BANKING_DIR = tmpDir;
  process.env.APP_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
});

afterAll(async () => {
  process.env.BANKING_DIR = origBankingDir;
  process.env.APP_ENCRYPTION_KEY = origKey;
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  await db.$disconnect();
});

async function mkUser(tag: string) {
  return db.user.create({
    data: {
      entraOid: `bkimg-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@bkimg.test`,
      displayName: tag,
      role: "EMPLOYEE",
    },
  });
}

function req(userId?: string) {
  const url = userId
    ? `http://localhost:3000/api/profile/banking/image?userId=${userId}`
    : "http://localhost:3000/api/profile/banking/image";
  return new NextRequest(url);
}

describe("GET /api/profile/banking/image (H4 decrypt-on-read)", () => {
  it("round-trips an encrypted-at-rest cheque image back to the original bytes", async () => {
    const user = await mkUser("owner1");
    const { absolutePath } = await storeChequeUpload(user.id, {
      name: "cheque.png",
      type: "image/png",
      bytes: FIXTURE_PNG,
    });
    await recordChequeUpload(user.id, absolutePath);
    // Confirm it really is encrypted on disk.
    expect(isEncryptedBlob(fs.readFileSync(absolutePath))).toBe(true);

    mockedAuth.mockResolvedValue({ user: { id: user.id, role: "EMPLOYEE" } } as never);
    const res = await imageGET(req());
    expect(res.status).toBe(200);
    const served = Buffer.from(await res.arrayBuffer());
    expect(served.equals(FIXTURE_PNG)).toBe(true);
  });

  it("serves a LEGACY plaintext image (no magic prefix) unchanged", async () => {
    const user = await mkUser("owner2");
    const userDir = path.join(tmpDir, user.id);
    fs.mkdirSync(userDir, { recursive: true });
    const legacyPath = path.join(userDir, "legacy.png");
    fs.writeFileSync(legacyPath, FIXTURE_PNG); // plaintext, as written before the migration
    await db.bankingInfo.create({ data: { userId: user.id, chequeImagePath: legacyPath } });

    mockedAuth.mockResolvedValue({ user: { id: user.id, role: "EMPLOYEE" } } as never);
    const res = await imageGET(req());
    expect(res.status).toBe(200);
    const served = Buffer.from(await res.arrayBuffer());
    expect(served.equals(FIXTURE_PNG)).toBe(true);
  });
});

describe("GET /api/profile/banking/image — cross-user disclosure is audited (F1)", () => {
  async function seedImage(tag: string) {
    const user = await mkUser(tag);
    const { absolutePath } = await storeChequeUpload(user.id, {
      name: "cheque.png",
      type: "image/png",
      bytes: FIXTURE_PNG,
    });
    await recordChequeUpload(user.id, absolutePath);
    const banking = await db.bankingInfo.findUniqueOrThrow({ where: { userId: user.id } });
    return { user, bankingId: banking.id };
  }

  it("writes exactly ONE banking.view row (actor=finance, target=owner) when FINANCE fetches another user's image", async () => {
    const { user: owner, bankingId } = await seedImage("f1-owner");
    const finance = await mkUser("f1-finance");

    mockedAuth.mockResolvedValue({ user: { id: finance.id, role: "FINANCE" } } as never);
    const res = await imageGET(req(owner.id));
    expect(res.status).toBe(200);
    const served = Buffer.from(await res.arrayBuffer());
    expect(served.equals(FIXTURE_PNG)).toBe(true);

    const rows = await db.auditLog.findMany({
      where: { action: "banking.view", actorId: finance.id, targetId: bankingId },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].targetType).toBe("BankingInfo");
    expect(rows[0].detail).toMatchObject({ targetUserId: owner.id, via: "image" });
  });

  it("writes NO audit row when a user fetches their OWN image", async () => {
    const { user: owner, bankingId } = await seedImage("f1-self");

    mockedAuth.mockResolvedValue({ user: { id: owner.id, role: "EMPLOYEE" } } as never);
    const res = await imageGET(req()); // no userId -> own image
    expect(res.status).toBe(200);

    const rows = await db.auditLog.findMany({
      where: { action: "banking.view", actorId: owner.id, targetId: bankingId },
    });
    expect(rows).toHaveLength(0);
  });
});
