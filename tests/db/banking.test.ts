import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";
import {
  storeChequeUpload,
  recordChequeUpload,
  confirmBanking,
  validateBankingNumbers,
  getOwnBanking,
  listBankingSummaryForFinance,
  revealBankingForFinance,
  canAccessBanking,
} from "@/lib/banking";
import { isEncryptedBlob, decryptBlob } from "@/lib/crypto";
import { scanCheque } from "@/lib/scan/cheque";

const db = new PrismaClient();

let tmpDir: string;
const origBankingDir = process.env.BANKING_DIR;
const origKey = process.env.APP_ENCRYPTION_KEY;

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "banking-db-test-"));
  process.env.BANKING_DIR = tmpDir;
  process.env.APP_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
});

afterAll(async () => {
  process.env.BANKING_DIR = origBankingDir;
  process.env.APP_ENCRYPTION_KEY = origKey;
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  await db.$disconnect();
});

const FIXTURE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

async function mkUser(tag: string, role: "EMPLOYEE" | "FINANCE" | "ADMIN" = "EMPLOYEE") {
  return db.user.create({
    data: {
      entraOid: `bk-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@bk.test`,
      displayName: tag,
      role,
    },
  });
}

async function uploadCheque(userId: string) {
  const { absolutePath } = await storeChequeUpload(userId, { name: "cheque.png", type: "image/png", bytes: FIXTURE_PNG });
  const row = await recordChequeUpload(userId, absolutePath);
  return { absolutePath, row };
}

describe("validateBankingNumbers", () => {
  it("rejects a malformed transit number", () => {
    expect(() =>
      validateBankingNumbers({ transitNumber: "1234", institutionNumber: "004", accountNumber: "12345" })
    ).toThrow(/invalid/);
  });

  it("rejects a malformed institution number", () => {
    expect(() =>
      validateBankingNumbers({ transitNumber: "12345", institutionNumber: "04", accountNumber: "12345" })
    ).toThrow(/invalid/);
  });

  it("rejects an account number outside 5-12 digits", () => {
    expect(() =>
      validateBankingNumbers({ transitNumber: "12345", institutionNumber: "004", accountNumber: "1234" })
    ).toThrow(/invalid/);
    expect(() =>
      validateBankingNumbers({ transitNumber: "12345", institutionNumber: "004", accountNumber: "1234567890123" })
    ).toThrow(/invalid/);
  });

  it("accepts well-formed numbers", () => {
    expect(() =>
      validateBankingNumbers({ transitNumber: "12345", institutionNumber: "004", accountNumber: "1234567" })
    ).not.toThrow();
  });
});

describe("storeChequeUpload + recordChequeUpload", () => {
  it("stores the file under BANKING_DIR/<userId> and creates a BankingInfo row with numbers null", async () => {
    const user = await mkUser("upload1");
    const { absolutePath, row } = await uploadCheque(user.id);

    expect(absolutePath.startsWith(path.join(tmpDir, user.id))).toBe(true);
    expect(fs.existsSync(absolutePath)).toBe(true);
    expect(row.userId).toBe(user.id);
    expect(row.chequeImagePath).toBe(absolutePath);
    expect(row.transitNumber).toBeNull();
    expect(row.confirmedAt).toBeNull();
  });

  it("rejects unsupported file types", async () => {
    const user = await mkUser("upload2");
    await expect(
      storeChequeUpload(user.id, { name: "evil.exe", type: "application/x-msdownload", bytes: Buffer.from("x") })
    ).rejects.toThrow(/unsupported/);
  });

  it("re-uploading resets any previously confirmed numbers", async () => {
    const user = await mkUser("upload3");
    await uploadCheque(user.id);
    await confirmBanking(user.id, { transitNumber: "12345", institutionNumber: "004", accountNumber: "1234567" });

    const { row } = await uploadCheque(user.id);
    expect(row.transitNumber).toBeNull();
    expect(row.confirmedAt).toBeNull();
  });

  it("H4: stores the cheque image ENCRYPTED at rest and decrypts back to the original bytes", async () => {
    const user = await mkUser("upload4");
    const { absolutePath } = await uploadCheque(user.id);

    const onDisk = fs.readFileSync(absolutePath);
    // Magic prefix present -> encrypted; the original PNG signature is NOT in the raw file.
    expect(isEncryptedBlob(onDisk)).toBe(true);
    expect(onDisk.subarray(0, 5).toString("utf8")).toBe("ENCv1");
    expect(onDisk.includes(FIXTURE_PNG)).toBe(false);
    // Decrypts back to exactly the stored plaintext.
    expect(decryptBlob(onDisk).equals(FIXTURE_PNG)).toBe(true);
  });
});

describe("confirmBanking", () => {
  it("throws not-found when no cheque has been uploaded yet", async () => {
    const user = await mkUser("confirm1");
    await expect(
      confirmBanking(user.id, { transitNumber: "12345", institutionNumber: "004", accountNumber: "1234567" })
    ).rejects.toThrow(/not found/);
  });

  it("encrypts and stores the numbers, stamps confirmedAt, and audits banking.update without the numbers in the detail", async () => {
    const user = await mkUser("confirm2");
    await uploadCheque(user.id);

    const row = await confirmBanking(user.id, { transitNumber: "12345", institutionNumber: "004", accountNumber: "1234567" });

    expect(row.confirmedAt).not.toBeNull();
    // Stored ciphertext must never equal (or contain) the plaintext number.
    expect(row.transitNumber).not.toBe("12345");
    expect(row.transitNumber).not.toContain("12345");
    expect(row.accountNumber).not.toContain("1234567");

    const audit = await db.auditLog.findFirst({
      where: { targetType: "BankingInfo", targetId: row.id, action: "banking.update" },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.actorId).toBe(user.id);
    const detailStr = JSON.stringify(audit?.detail);
    // Field names, not values.
    expect(detailStr).toContain("transitNumber");
    expect(detailStr).not.toContain("12345");
    expect(detailStr).not.toContain("1234567");
  });

  it("rejects an invalid patch without writing anything", async () => {
    const user = await mkUser("confirm3");
    await uploadCheque(user.id);
    await expect(
      confirmBanking(user.id, { transitNumber: "bad", institutionNumber: "004", accountNumber: "1234567" })
    ).rejects.toThrow(/invalid/);

    const row = await db.bankingInfo.findUnique({ where: { userId: user.id } });
    expect(row?.confirmedAt).toBeNull();
  });
});

describe("getOwnBanking / listBankingSummaryForFinance / revealBankingForFinance", () => {
  it("decrypts numbers for the owner's own GET and audits banking.view (self)", async () => {
    const user = await mkUser("view1");
    await uploadCheque(user.id);
    await confirmBanking(user.id, { transitNumber: "54321", institutionNumber: "010", accountNumber: "9876543" });

    const own = await getOwnBanking(user.id);
    expect(own?.transitNumber).toBe("54321");
    expect(own?.institutionNumber).toBe("010");
    expect(own?.accountNumber).toBe("9876543");
    expect(own?.hasImage).toBe(true);

    const audit = await db.auditLog.findFirst({
      where: { actorId: user.id, action: "banking.view" },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect(JSON.stringify(audit?.detail)).toContain("self");
  });

  it("returns null for a user with no banking row", async () => {
    const user = await mkUser("view2");
    expect(await getOwnBanking(user.id)).toBeNull();
  });

  it("H3: the finance summary is MASKED — last-3 only, no full account numbers", async () => {
    const user = await mkUser("view3");
    await uploadCheque(user.id);
    await confirmBanking(user.id, { transitNumber: "00152", institutionNumber: "004", accountNumber: "1112223" });

    const rows = await listBankingSummaryForFinance();
    const mine = rows.find((r) => r.userId === user.id);
    expect(mine).toBeDefined();
    expect(mine?.accountLast3).toBe("223");
    expect(mine?.displayName).toBe("view3");
    // No full numbers anywhere in the serialized summary.
    const json = JSON.stringify(rows);
    expect(json).not.toContain("1112223");
    expect(json).not.toContain("00152");
    // The summary shape has no full-number fields at all.
    expect(mine as Record<string, unknown>).not.toHaveProperty("accountNumber");
    expect(mine as Record<string, unknown>).not.toHaveProperty("transitNumber");
  });

  it("H3: revealBankingForFinance returns full numbers AND writes a banking.view audit row", async () => {
    const finance = await mkUser("view4-fin", "FINANCE");
    const owner = await mkUser("view4-own");
    await uploadCheque(owner.id);
    await confirmBanking(owner.id, { transitNumber: "22222", institutionNumber: "003", accountNumber: "7776665" });

    const revealed = await revealBankingForFinance(finance.id, owner.id);
    expect(revealed?.transitNumber).toBe("22222");
    expect(revealed?.institutionNumber).toBe("003");
    expect(revealed?.accountNumber).toBe("7776665");

    const audit = await db.auditLog.findFirst({
      where: { actorId: finance.id, action: "banking.view" },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.targetType).toBe("BankingInfo");
    expect(JSON.stringify(audit?.detail)).toContain(owner.id);
  });

  it("revealBankingForFinance returns null for a user with no banking row", async () => {
    const finance = await mkUser("view5-fin", "FINANCE");
    const owner = await mkUser("view5-own");
    expect(await revealBankingForFinance(finance.id, owner.id)).toBeNull();
  });
});

describe("canAccessBanking (access matrix)", () => {
  it("allows the owner", () => {
    expect(canAccessBanking("u1", { id: "u1", role: "EMPLOYEE" })).toBe(true);
  });

  it("denies a different EMPLOYEE", () => {
    expect(canAccessBanking("u1", { id: "u2", role: "EMPLOYEE" })).toBe(false);
  });

  it("allows FINANCE and ADMIN regardless of ownership", () => {
    expect(canAccessBanking("u1", { id: "u2", role: "FINANCE" })).toBe(true);
    expect(canAccessBanking("u1", { id: "u2", role: "ADMIN" })).toBe(true);
  });
});

function mockClient(responses: Array<{ parsed_output: unknown; stop_reason?: string }>) {
  const responsesCopy = [...responses];
  const parse = async () => {
    const next = responsesCopy.shift();
    if (!next) throw new Error("mockClient: no more queued responses");
    return { stop_reason: "end_turn", ...next };
  };
  return { messages: { parse } } as never;
}

describe("scanCheque", () => {
  const FIXTURE = path.join(os.tmpdir(), `cheque-fixture-${Date.now()}.png`);
  beforeAll(() => {
    fs.writeFileSync(FIXTURE, FIXTURE_PNG);
  });
  afterAll(() => {
    if (fs.existsSync(FIXTURE)) fs.rmSync(FIXTURE);
  });

  it("returns suggestions from a mocked client", async () => {
    const client = mockClient([
      { parsed_output: { transitNumber: "12345", institutionNumber: "004", accountNumber: "1234567" } },
    ]);
    const out = await scanCheque(FIXTURE, client);
    expect(out).toEqual({ transitNumber: "12345", institutionNumber: "004", accountNumber: "1234567" });
  });

  it("retries once on a schema-invalid response, then succeeds", async () => {
    const client = mockClient([
      { parsed_output: null },
      { parsed_output: { transitNumber: "00152", institutionNumber: "003", accountNumber: "9998887" } },
    ]);
    const out = await scanCheque(FIXTURE, client);
    expect(out.transitNumber).toBe("00152");
  });

  it("throws (scan-failure -> manual entry path) when the model refuses", async () => {
    const client = mockClient([{ parsed_output: null, stop_reason: "refusal" }]);
    await expect(scanCheque(FIXTURE, client)).rejects.toThrow(/refus/i);
  });

  it("throws after two schema-invalid responses (manual entry path)", async () => {
    const client = mockClient([{ parsed_output: null }, { parsed_output: null }]);
    await expect(scanCheque(FIXTURE, client)).rejects.toThrow(/no schema-valid output/);
  });
});
