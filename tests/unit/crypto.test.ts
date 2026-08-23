import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import crypto from "node:crypto";
import {
  encryptField,
  decryptField,
  encryptBlob,
  decryptBlob,
  isEncryptedBlob,
  readMaybeEncryptedBlob,
} from "@/lib/crypto";

const ORIGINAL_KEY = process.env.APP_ENCRYPTION_KEY;

beforeEach(() => {
  process.env.APP_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
});

afterEach(() => {
  if (ORIGINAL_KEY === undefined) delete process.env.APP_ENCRYPTION_KEY;
  else process.env.APP_ENCRYPTION_KEY = ORIGINAL_KEY;
});

describe("encryptField / decryptField", () => {
  it("round-trips a plaintext value", () => {
    const stored = encryptField("12345");
    expect(stored).not.toContain("12345");
    expect(decryptField(stored)).toBe("12345");
  });

  it("produces an iv:tag:ciphertext base64 triple with a fresh iv each time", () => {
    const a = encryptField("00100999123456");
    const b = encryptField("00100999123456");
    expect(a.split(":")).toHaveLength(3);
    expect(a).not.toBe(b); // random IV -> different ciphertext for the same plaintext
    expect(decryptField(a)).toBe("00100999123456");
    expect(decryptField(b)).toBe("00100999123456");
  });

  it("throws on tamper detection when a ciphertext byte is flipped", () => {
    const stored = encryptField("87654321");
    const [iv, tag, ciphertext] = stored.split(":");
    const bytes = Buffer.from(ciphertext, "base64");
    bytes[0] = bytes[0] ^ 0xff; // flip a byte
    const tampered = [iv, tag, bytes.toString("base64")].join(":");
    expect(() => decryptField(tampered)).toThrow();
  });

  it("throws an /encryption key/ error on encrypt when the key is unset", () => {
    delete process.env.APP_ENCRYPTION_KEY;
    expect(() => encryptField("12345")).toThrow(/encryption key/);
  });

  it("throws an /encryption key/ error on decrypt when the key is unset", () => {
    const stored = encryptField("12345");
    delete process.env.APP_ENCRYPTION_KEY;
    expect(() => decryptField(stored)).toThrow(/encryption key/);
  });
});

describe("encryptField / decryptField with AAD (M8)", () => {
  it("round-trips when the same AAD is supplied on both sides", () => {
    const aad = "user-A|accountNumber";
    const stored = encryptField("1234567", aad);
    expect(decryptField(stored, aad)).toBe("1234567");
  });

  it("throws when decrypted with a DIFFERENT AAD (relocation oracle blocked)", () => {
    // A blob bound to user A's accountNumber must not decrypt under user B's AAD, even with
    // the read-fallback (the no-AAD retry also fails GCM auth on an AAD-bound blob).
    const stored = encryptField("1234567", "user-A|accountNumber");
    expect(() => decryptField(stored, "user-B|accountNumber")).toThrow();
    expect(() => decryptField(stored, "user-A|transitNumber")).toThrow();
  });

  it("read-fallback decrypts a LEGACY (no-AAD) blob when an AAD is requested", () => {
    const legacy = encryptField("54321"); // written before the AAD migration
    // A reader that now passes an AAD must still recover the legacy plaintext.
    expect(decryptField(legacy, "user-A|transitNumber")).toBe("54321");
  });

  it("a legacy blob still round-trips with no AAD on either side", () => {
    const legacy = encryptField("00152");
    expect(decryptField(legacy)).toBe("00152");
  });

  it("re-throws a NON-auth error from the AAD attempt instead of falling back to no-AAD (F3)", () => {
    // The read-fallback must trigger ONLY on the GCM auth failure. A different fault (here a
    // simulated non-auth failure at createDecipheriv) must propagate immediately, NOT be masked
    // by a silent no-AAD retry. Teeth: with the old broad catch, createDecipheriv is called
    // twice (a retry); with the narrow catch it is called once and the original error escapes.
    const stored = encryptField("42", "user-A|accountNumber");
    const spy = vi.spyOn(crypto, "createDecipheriv").mockImplementation(() => {
      throw new Error("boom: non-auth decipher failure");
    });
    try {
      expect(() => decryptField(stored, "user-A|accountNumber")).toThrow(/boom/);
      expect(spy).toHaveBeenCalledTimes(1); // no no-AAD retry
    } finally {
      spy.mockRestore();
    }
  });

  it("propagates a malformed-format error (non-auth) when an AAD is requested (F3)", () => {
    expect(() => decryptField("not-a-valid-triple", "user-A|accountNumber")).toThrow(
      /invalid encrypted field format/
    );
  });
});

describe("encryptBlob / decryptBlob / isEncryptedBlob (H4)", () => {
  it("round-trips arbitrary bytes and carries the ENCv1 magic prefix", () => {
    const plain = crypto.randomBytes(256);
    const enc = encryptBlob(plain);
    expect(isEncryptedBlob(enc)).toBe(true);
    expect(enc.subarray(0, 5).toString("utf8")).toBe("ENCv1");
    // Ciphertext must not contain the plaintext.
    expect(enc.subarray(5).includes(plain)).toBe(false);
    expect(decryptBlob(enc).equals(plain)).toBe(true);
  });

  it("isEncryptedBlob is false for plaintext bytes; readMaybeEncryptedBlob passes them through", () => {
    const legacy = Buffer.from("\x89PNG\r\n plain image bytes");
    expect(isEncryptedBlob(legacy)).toBe(false);
    expect(readMaybeEncryptedBlob(legacy).equals(legacy)).toBe(true);
  });

  it("readMaybeEncryptedBlob decrypts an encrypted blob", () => {
    const plain = Buffer.from("void cheque bytes 9998887");
    const enc = encryptBlob(plain);
    expect(readMaybeEncryptedBlob(enc).equals(plain)).toBe(true);
  });
});
