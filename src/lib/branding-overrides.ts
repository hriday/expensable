import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { db } from "@/lib/db";
import { assertUploadSizeOk, extensionForUploadType } from "@/lib/receipt-files";

export type BrandingAssetKey = "logo" | "logo-email" | "favicon" | "login-bg";
export const BRANDING_ASSET_KEYS: readonly BrandingAssetKey[] = ["logo", "logo-email", "favicon", "login-bg"];

// Every stored-asset extension we might leave behind for a key — used both to resolve an
// override at serve time and to clean up stale extensions when a key is re-uploaded in a
// different format (one file per key).
const KNOWN_EXTENSIONS = [".png", ".jpg", ".webp", ".ico"];

// Same downscale ceiling as the receipt/cheque upload pipeline (receipt-files.ts' MAX_EDGE) —
// duplicated rather than imported since it's a private constant there.
const MAX_EDGE = 2576;

// ICO file signature (reserved=0, type=1 "icon", 0 in LE) — the first 4 bytes of every valid
// .ico. Rejects anything that merely claims to be image/x-icon without the real header.
const ICO_MAGIC = Buffer.from([0x00, 0x00, 0x01, 0x00]);

function isValidIco(bytes: Buffer): boolean {
  return bytes.length >= 4 && bytes.subarray(0, 4).equals(ICO_MAGIC);
}

// image/x-icon is only meaningful for favicons — accepting it for logo/login-bg would just
// invite browsers to mis-render an unexpected content type. SVG is deliberately never
// allowed here: a stored, admin-uploaded SVG is a script vector (unlike the read-only
// bundled BRANDING_DIR skins, this directory accepts untrusted uploads).
//
// logo-email is PNG-only: it's embedded in HTML emails and served back from the legacy,
// literal logo-email.png route (branding-assets/[asset]), and Outlook desktop's Word-based
// rendering engine can't display WebP at all (and treats JPEG inconsistently), so accepting
// those formats here would silently break the email logo for a large chunk of recipients.
function isAllowedType(key: BrandingAssetKey, type: string): boolean {
  if (key === "logo-email") return type === "image/png";
  if (type === "image/png" || type === "image/jpeg" || type === "image/webp") return true;
  if (type === "image/x-icon" && key === "favicon") return true;
  return false;
}

export function brandingOverridesDir(): string {
  return path.resolve(process.env.BRANDING_OVERRIDES_DIR ?? "./data/branding-overrides");
}

/**
 * Stores an admin-uploaded branding asset as `<key>.<ext>` in the overrides dir, replacing
 * any previously-stored extension for that key (one file per key), and audits the change
 * (key + extension only — never bytes or paths, matching the audit pattern used elsewhere
 * for uploads). Returns the stored filename.
 */
export async function storeBrandingAsset(
  actorId: string,
  key: BrandingAssetKey,
  file: { type: string; bytes: Buffer }
): Promise<string> {
  if (!isAllowedType(key, file.type)) {
    throw new Error(`unsupported file type: ${file.type || "unknown"}`);
  }
  assertUploadSizeOk(file.bytes);

  // extensionForUploadType only knows the receipt-pipeline types (jpeg/png/webp/heic/pdf) —
  // it doesn't know image/x-icon, and sharp can't process ICO. Favicons bypass the sharp
  // pipeline entirely: a magic-byte check stands in for "real image" validation, since these
  // assets are served back from an UNAUTHENTICATED public endpoint and a bare content-type
  // check on the upload would let anything through.
  let ext: string;
  let bytes: Buffer;
  if (file.type === "image/x-icon") {
    if (!isValidIco(file.bytes)) throw new Error(`unsupported file type: ${file.type || "unknown"}`);
    ext = ".ico";
    bytes = file.bytes;
  } else {
    const resolvedExt = extensionForUploadType(file.type);
    if (!resolvedExt) throw new Error(`unsupported file type: ${file.type || "unknown"}`);
    ext = resolvedExt;
    const format = resolvedExt === ".png" ? "png" : resolvedExt === ".webp" ? "webp" : "jpeg";
    // Unconditionally re-encode through sharp — never just size-gate and store the original
    // bytes. A valid-header PNG can carry an arbitrary trailing payload (e.g. appended
    // <script> bytes) past a header-only check; re-encoding rebuilds the file from decoded
    // pixel data, so nothing outside the actual image survives. Also serves as the
    // "is this really a decodable image" check: sharp throws on garbage bytes, which we
    // rethrow as the standard unsupported-type error.
    try {
      bytes = await sharp(file.bytes, { failOn: "error" })
        .rotate()
        .resize(MAX_EDGE, MAX_EDGE, { fit: "inside", withoutEnlargement: true })
        .toFormat(format)
        .toBuffer();
    } catch {
      throw new Error(`unsupported file type: ${file.type || "unknown"}`);
    }
  }

  const dir = brandingOverridesDir();
  fs.mkdirSync(dir, { recursive: true });

  const storedName = `${key}${ext}`;
  const absolutePath = path.join(dir, storedName);
  const containingDir = dir + path.sep;
  if (!absolutePath.startsWith(containingDir)) throw new Error("invalid storage path");

  // One file per key — remove any other extension previously stored for this key before
  // writing the new one.
  for (const knownExt of KNOWN_EXTENSIONS) {
    if (knownExt === ext) continue;
    const stalePath = path.join(dir, `${key}${knownExt}`);
    if (fs.existsSync(stalePath)) fs.rmSync(stalePath);
  }

  fs.writeFileSync(absolutePath, bytes);

  await db.auditLog.create({
    data: {
      actorId,
      action: "branding.asset_update",
      targetType: "BrandingAsset",
      targetId: key,
      detail: { key, extension: ext },
    },
  });

  return storedName;
}
