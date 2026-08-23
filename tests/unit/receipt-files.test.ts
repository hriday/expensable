import { describe, it, expect, beforeEach, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { storeReceiptUpload, receiptsDir, normalizeUploadBytes, isAllowedUploadType, extensionForUploadType } from "@/lib/receipt-files";

const FIXTURE = path.join(__dirname, "fixture-1px.png");
const FIXTURE_BYTES = fs.readFileSync(FIXTURE);

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "receipts-test-"));
  process.env.RECEIPTS_DIR = tmpDir;
  process.env.MAX_UPLOAD_MB = "15";
});

afterAll(() => {
  if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("upload allow-list is prototype-safe (L6)", () => {
  it("isAllowedUploadType returns false for prototype keys", () => {
    expect(isAllowedUploadType("constructor")).toBe(false);
    expect(isAllowedUploadType("__proto__")).toBe(false);
    expect(isAllowedUploadType("toString")).toBe(false);
    // sanity: a genuinely allowed type still passes
    expect(isAllowedUploadType("image/png")).toBe(true);
  });

  it("extensionForUploadType returns undefined (not a prototype function) for prototype keys", () => {
    expect(extensionForUploadType("constructor")).toBeUndefined();
    expect(extensionForUploadType("__proto__")).toBeUndefined();
    expect(extensionForUploadType("image/jpeg")).toBe(".jpg");
  });
});

describe("storeReceiptUpload", () => {
  it("rejects unsupported file types", async () => {
    await expect(
      storeReceiptUpload("user1", { name: "malware.exe", type: "application/x-msdownload", bytes: Buffer.from("x") })
    ).rejects.toThrow(/unsupported/);

    await expect(
      storeReceiptUpload("user1", { name: "notes.txt", type: "text/plain", bytes: Buffer.from("hello") })
    ).rejects.toThrow(/unsupported/);
  });

  it("rejects files over MAX_UPLOAD_MB", async () => {
    process.env.MAX_UPLOAD_MB = "1";
    const big = Buffer.alloc(2 * 1024 * 1024, 1);
    await expect(
      storeReceiptUpload("user1", { name: "big.png", type: "image/png", bytes: big })
    ).rejects.toThrow(/too large/);
  });

  it("stores a small PNG under the user's folder inside RECEIPTS_DIR", async () => {
    const { absolutePath, storedName } = await storeReceiptUpload("user1", {
      name: "receipt.png",
      type: "image/png",
      bytes: FIXTURE_BYTES,
    });

    expect(storedName).toMatch(/^[\w-]+\.png$/);
    const userDir = path.join(receiptsDir(), "user1");
    expect(absolutePath).toBe(path.join(userDir, storedName));
    expect(fs.existsSync(absolutePath)).toBe(true);
  });

  it("sanitizes path traversal attempts in the file name", async () => {
    const { absolutePath } = await storeReceiptUpload("user1", {
      name: "../../evil.png",
      type: "image/png",
      bytes: FIXTURE_BYTES,
    });

    const userDir = path.join(receiptsDir(), "user1");
    expect(absolutePath.startsWith(userDir)).toBe(true);
    expect(fs.existsSync(absolutePath)).toBe(true);
  });

  it("sanitizes path traversal attempts in the userId", async () => {
    const { absolutePath } = await storeReceiptUpload("../../etc", {
      name: "receipt.png",
      type: "image/png",
      bytes: FIXTURE_BYTES,
    });

    expect(absolutePath.startsWith(receiptsDir())).toBe(true);
  });
});

// L10: application/pdf intake trusted the declared Content-Type with no check on the bytes
// themselves - a magic-byte check now runs before anything is stored.
describe("normalizeUploadBytes: PDF magic-byte check (L10)", () => {
  it("passes through bytes that genuinely start with the %PDF- magic string", async () => {
    const real = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.from("1 0 obj\n<< >>\nendobj")]);
    const out = await normalizeUploadBytes("application/pdf", real, ".pdf");
    expect(out).toEqual(real);
  });

  it("rejects bytes that don't start with %PDF- even though Content-Type claims application/pdf", async () => {
    const fake = Buffer.from("this is definitely not a pdf file");
    await expect(normalizeUploadBytes("application/pdf", fake, ".pdf")).rejects.toThrow(/%PDF-|magic/i);
  });

  it("storeReceiptUpload rejects a fake-PDF end to end (via the ALLOWED application/pdf branch)", async () => {
    await expect(
      storeReceiptUpload("user1", { name: "receipt.pdf", type: "application/pdf", bytes: Buffer.from("not a pdf") })
    ).rejects.toThrow(/%PDF-|magic/i);
  });
});
