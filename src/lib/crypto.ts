import crypto from "node:crypto";

// Field-level encryption for sensitive DB columns (banking numbers) and cheque-image bytes
// at rest. AES-256-GCM. String fields are stored as an "iv:tag:ciphertext" base64 triple;
// binary blobs (cheque images) are stored as a "ENCv1" magic prefix + iv + tag + ciphertext.
// Never log plaintext or ciphertext — callers should only ever log field NAMES when auditing.
//
// M8 (GCM AAD): callers MAY bind a ciphertext to its owner/column by passing an `aad` string
// (e.g. `${userId}|accountNumber`). New banking writes always pass AAD, which defeats the
// relocation oracle (a blob for user A / field accountNumber won't decrypt under user B's AAD).
// decryptField implements a READ-FALLBACK: it first tries the AAD, then retries WITHOUT it, so
// legacy rows written before the AAD migration keep decrypting during and after the migration.

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

// Magic prefix marking an at-rest blob (cheque image) as encrypted. A blob without this
// prefix is treated as legacy plaintext by the read paths (backward compatible).
const BLOB_MAGIC = Buffer.from("ENCv1", "utf8");

function getKey(): Buffer {
  const b64 = process.env.APP_ENCRYPTION_KEY;
  if (!b64) throw new Error("APP_ENCRYPTION_KEY encryption key is not set");
  const key = Buffer.from(b64, "base64");
  if (key.length !== 32) {
    throw new Error("APP_ENCRYPTION_KEY encryption key must decode to 32 bytes (base64-encoded)");
  }
  return key;
}

export function encryptField(plain: string, aad?: string): string {
  const key = getKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(":");
}

function decryptFieldOnce(stored: string, aad?: string): string {
  const key = getKey();
  const parts = stored.split(":");
  if (parts.length !== 3) throw new Error("invalid encrypted field format");
  const [ivB64, tagB64, ciphertextB64] = parts;
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const ciphertext = Buffer.from(ciphertextB64, "base64");
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  if (aad !== undefined) decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plain.toString("utf8");
}

// The specific AES-GCM authentication failure OpenSSL raises when the auth tag doesn't verify —
// i.e. the AAD was absent/different, the ciphertext/tag was tampered, or the key is wrong. Node
// surfaces it as this message ("Unsupported state or unable to authenticate data"). ONLY this
// failure is a valid trigger for the legacy no-AAD read-fallback; every other error (malformed
// format, wrong key length, bad base64) is a real fault that must not be masked.
function isGcmAuthError(err: unknown): boolean {
  return err instanceof Error && /unable to authenticate data|unsupported state/i.test(err.message);
}

export function decryptField(stored: string, aad?: string): string {
  if (aad === undefined) return decryptFieldOnce(stored);
  try {
    return decryptFieldOnce(stored, aad);
  } catch (err) {
    // Read-fallback: retry WITHOUT AAD ONLY for the GCM auth failure a legacy (pre-migration,
    // no-AAD) blob produces when decrypted with an AAD. Re-throw any other error rather than
    // silently masking it. A blob written WITH AAD but decrypted under the WRONG AAD still fails
    // this no-AAD retry too (its tag was computed over the original AAD), so cross-owner
    // relocation remains undecryptable.
    if (!isGcmAuthError(err)) throw err;
    return decryptFieldOnce(stored);
  }
}

// --- Binary blob encryption (cheque images at rest, H4) ---

// True if `buf` starts with the encrypted-blob magic prefix.
export function isEncryptedBlob(buf: Buffer): boolean {
  return buf.length >= BLOB_MAGIC.length && buf.subarray(0, BLOB_MAGIC.length).equals(BLOB_MAGIC);
}

// Encrypt raw bytes into a self-describing envelope: MAGIC | iv | tag | ciphertext.
export function encryptBlob(plain: Buffer, aad?: string): Buffer {
  const key = getKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([BLOB_MAGIC, iv, tag, ciphertext]);
}

// Decrypt an envelope produced by encryptBlob. Throws if the buffer isn't an encrypted blob.
export function decryptBlob(buf: Buffer, aad?: string): Buffer {
  if (!isEncryptedBlob(buf)) throw new Error("not an encrypted blob");
  const key = getKey();
  let offset = BLOB_MAGIC.length;
  const iv = buf.subarray(offset, offset + IV_BYTES);
  offset += IV_BYTES;
  const tag = buf.subarray(offset, offset + TAG_BYTES);
  offset += TAG_BYTES;
  const ciphertext = buf.subarray(offset);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  if (aad !== undefined) decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

// Read a possibly-encrypted at-rest blob: decrypt if it carries the magic prefix, otherwise
// return it unchanged (legacy plaintext — backward compatible during/after the migration).
export function readMaybeEncryptedBlob(buf: Buffer, aad?: string): Buffer {
  return isEncryptedBlob(buf) ? decryptBlob(buf, aad) : buf;
}
