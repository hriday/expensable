import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import sharp from "sharp";
import { ReceiptSource, ReportStatus, Receipt } from "@prisma/client";
import { db } from "@/lib/db";
import { heicDecodeToJpeg } from "@/lib/heic-decode";
import { enqueueScanReceipt } from "@/lib/queue";
import { resolveApprovers, resolveSecondApprovers } from "@/lib/approvals";
import { defaultEntityId } from "@/lib/dimensions";

const ALLOWED: Record<string, string> = {
  "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp",
  "image/heic": ".jpg", "image/heif": ".jpg", // converted
  "application/pdf": ".pdf",
};
const MAX_EDGE = 2576;

// Shared with intake channels (SMS/email) that need to filter attachments before
// attempting the (more expensive) full upload pipeline, without duplicating the map.
export function isAllowedUploadType(contentType: string): boolean {
  // L6: `in` walks the prototype chain, so `"constructor"`/`"__proto__"` would falsely match.
  return Object.hasOwn(ALLOWED, contentType);
}

// Shared with other upload pipelines (e.g. banking cheque uploads) that need the same
// type→extension mapping without duplicating the ALLOWED table.
export function extensionForUploadType(contentType: string): string | undefined {
  // L6: a bare index would return a prototype function (e.g. `ALLOWED["constructor"]`) for a
  // prototype key — gate on own-property so unknown/prototype keys resolve to undefined.
  return Object.hasOwn(ALLOWED, contentType) ? ALLOWED[contentType] : undefined;
}

export function assertUploadSizeOk(bytes: Buffer): void {
  const maxBytes = Number(process.env.MAX_UPLOAD_MB ?? 15) * 1024 * 1024;
  if (bytes.length > maxBytes) throw new Error(`file too large (max ${process.env.MAX_UPLOAD_MB ?? 15}MB)`);
}

// H8 (HEIC decompression bomb): `heic-convert`/`heic-decode` allocates a
// `width*height*4` RGBA buffer straight from the file's DECLARED dimensions (the `ispe`
// box below), with no cap — a few-hundred-KB HEIC declaring e.g. 20000x20000 triggers a
// ~1.6GB allocation before sharp's own (post-decode) pixel limit ever runs. 50 megapixels
// is generous for any real phone/camera photo (a 108MP flagship sensor tops out around
// 12000x9000 ≈ 108MP — this cap sits well below that only because no receipt photo is ever
// going to be a 100MP+ capture; tuned here for the DoS budget, not real-world photo sizes).
export const MAX_IMAGE_PIXELS = 50_000_000;

type IsoBmffBox = { type: string; start: number; end: number };

// Minimal ISO-BMFF (ISO/IEC 14496-12) box-header walk: reads only the length-prefixed
// box framing (size + 4-char type, with the 64-bit largesize extension) — never touches
// codec/pixel data, so its cost is bounded by the number of boxes in the container, not by
// any declared image dimension. Stops (returns whatever was parsed so far) on any malformed
// box rather than throwing or looping, since a truncated/corrupt file must fail closed via
// the caller (no `ispe` found -> reject), not crash this parser.
function iterateBoxes(buf: Buffer, start: number, end: number): IsoBmffBox[] {
  const boxes: IsoBmffBox[] = [];
  let offset = start;
  while (offset + 8 <= end) {
    const size32 = buf.readUInt32BE(offset);
    const type = buf.toString("latin1", offset + 4, offset + 8);
    let headerLen = 8;
    let size = size32;
    if (size32 === 1) {
      if (offset + 16 > end) break; // truncated 64-bit size field
      const hi = buf.readUInt32BE(offset + 8);
      const lo = buf.readUInt32BE(offset + 12);
      // A box bigger than 4GB is absurd/corrupt for our purposes (this is a receipt
      // attachment, capped at MAX_UPLOAD_MB long before it ever reaches here) - bail out
      // safely rather than reaching for BigInt (whose literal syntax needs ES2020+) just to
      // represent a size we're going to reject either way.
      if (hi !== 0) break;
      size = lo;
      headerLen = 16;
    } else if (size32 === 0) {
      size = end - offset; // "extends to end of enclosing container"
    }
    if (size < headerLen || offset + size > end) break; // malformed - stop, don't loop/throw
    boxes.push({ type, start: offset + headerLen, end: offset + size });
    offset += size;
  }
  return boxes;
}

// H8: reads the declared pixel dimensions out of every `ispe` (ImageSpatialExtents) box
// in a HEIF/HEIC container — nested under `meta` (a FullBox: 4 bytes version+flags before
// its children) > `iprp` > `ipco`, per the HEIF spec — WITHOUT invoking any HEVC/AV1 decode
// (libheif/heic-convert never sees the bytes until after this check passes). A real HEIC
// (iPhone/Android/converted) commonly carries more than one `ispe` — a full-res primary
// image plus a smaller thumbnail — so this returns the LARGEST width*height found across
// every one present, a deliberate over-approximation rather than resolving exactly which
// item id is "primary" via `ipma`/`pitm` (any item present could be the one actually
// decoded). Returns `null` — never `0` — when no `ispe` box is found at all (unrecognized/
// malformed structure); callers MUST fail closed on `null` exactly like an over-budget
// result, never treat "couldn't determine" as "assume small".
export function maxHeicDeclaredPixels(bytes: Buffer): number | null {
  try {
    const top = iterateBoxes(bytes, 0, bytes.length);
    const meta = top.find((b) => b.type === "meta");
    if (!meta) return null;
    const metaChildrenStart = meta.start + 4; // skip meta's FullBox version+flags
    if (metaChildrenStart > meta.end) return null;
    const iprp = iterateBoxes(bytes, metaChildrenStart, meta.end).find((b) => b.type === "iprp");
    if (!iprp) return null;
    const ipco = iterateBoxes(bytes, iprp.start, iprp.end).find((b) => b.type === "ipco");
    if (!ipco) return null;

    let best: number | null = null;
    for (const child of iterateBoxes(bytes, ipco.start, ipco.end)) {
      if (child.type !== "ispe" || child.end - child.start < 12) continue;
      // ispe is a FullBox: 4 bytes version+flags, then image_width(u32) + image_height(u32).
      const width = bytes.readUInt32BE(child.start + 4);
      const height = bytes.readUInt32BE(child.start + 8);
      const pixels = width * height;
      if (best === null || pixels > best) best = pixels;
    }
    return best;
  } catch {
    return null;
  }
}

// Plan 23 batch 3b — Layer A (coded-dimension early-out). The ispe pre-check above only sees
// the CONTAINER's declared dimensions; a crafted file can carry a small/innocuous `ispe` while
// its embedded HEVC bitstream's SPS (what libheif actually allocates from via
// image.get_width/get_height) specifies far larger real dimensions — historically also a
// libheif heap-overflow CVE class. This function reads the coded dimensions out of the HEVC SPS
// (in the same `ipco` we already walk for `ispe`) and returns true ONLY when it POSITIVELY
// detects an over-budget or grossly-mismatched size. It is a best-effort early-out, NOT the
// security boundary: the killable child (Layer C, heicDecodeToJpeg) is the guarantee. So it must
// NEVER reject a legitimate iPhone/Android HEIC — on ANY parse uncertainty it returns false
// (pass, let Layer C bound it). The real-fixture test is the false-positive guard.

// Locate the `ipco` (ItemPropertyContainer) range: meta (FullBox) > iprp > ipco.
function findIpcoRange(bytes: Buffer): IsoBmffBox | null {
  const top = iterateBoxes(bytes, 0, bytes.length);
  const meta = top.find((b) => b.type === "meta");
  if (!meta) return null;
  const metaChildrenStart = meta.start + 4; // skip meta's FullBox version+flags
  if (metaChildrenStart > meta.end) return null;
  const iprp = iterateBoxes(bytes, metaChildrenStart, meta.end).find((b) => b.type === "iprp");
  if (!iprp) return null;
  return iterateBoxes(bytes, iprp.start, iprp.end).find((b) => b.type === "ipco") ?? null;
}

// Minimal MSB-first bit reader over an RBSP, supporting u(n) and ue(v) (Exp-Golomb). Every read
// is guarded against running off the end of the buffer — an overrun throws, which the SPS parser
// treats as "unparseable" (skip, do not reject).
class BitReader {
  private pos = 0; // bit position
  constructor(private readonly buf: Buffer) {}
  private bit(): number {
    const bytePos = this.pos >> 3;
    if (bytePos >= this.buf.length) throw new Error("bit overrun");
    const shift = 7 - (this.pos & 7);
    this.pos++;
    return (this.buf[bytePos] >> shift) & 1;
  }
  u(n: number): number {
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 2 + this.bit();
    return v;
  }
  skip(n: number): void {
    for (let i = 0; i < n; i++) this.bit();
  }
  ue(): number {
    let z = 0;
    while (this.bit() === 0) {
      z++;
      if (z > 31) throw new Error("ue overrun");
    }
    let v = 0;
    for (let i = 0; i < z; i++) v = v * 2 + this.bit();
    return Math.pow(2, z) - 1 + v; // (1<<z) - 1 + trailing z bits
  }
}

// Strip HEVC emulation-prevention bytes: any 0x03 immediately following 0x00 0x00 (the
// `00 00 03` → `00 00` de-escaping) across the RBSP.
function stripEmulationPrevention(nal: Buffer): Buffer {
  const out: number[] = [];
  let zeros = 0;
  for (let i = 0; i < nal.length; i++) {
    const b = nal[i];
    if (zeros >= 2 && b === 0x03) {
      zeros = 0;
      continue; // drop the emulation-prevention byte
    }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}

// Parse one SPS NAL (raw, with 2-byte NAL header) → coded (width,height), or null if
// unparseable. Handles sub-layer profile/level presence when sps_max_sub_layers_minus1 > 0.
function parseSpsDimensions(nal: Buffer): { w: number; h: number } | null {
  try {
    const rbsp = stripEmulationPrevention(nal);
    if (rbsp.length < 3) return null;
    const br = new BitReader(rbsp.subarray(2)); // skip the 2-byte NAL unit header
    br.u(4); // sps_video_parameter_set_id
    const maxSubLayersMinus1 = br.u(3);
    br.u(1); // sps_temporal_id_nesting_flag
    // profile_tier_level(1, maxSubLayersMinus1): general layer = 12 bytes (96 bits).
    br.skip(96);
    if (maxSubLayersMinus1 > 0) {
      const profilePresent: number[] = [];
      const levelPresent: number[] = [];
      for (let i = 0; i < maxSubLayersMinus1; i++) {
        profilePresent.push(br.u(1));
        levelPresent.push(br.u(1));
      }
      for (let i = maxSubLayersMinus1; i < 8; i++) br.u(2); // reserved_zero_2bits padding
      for (let i = 0; i < maxSubLayersMinus1; i++) {
        if (profilePresent[i]) br.skip(88);
        if (levelPresent[i]) br.skip(8);
      }
    }
    br.ue(); // sps_seq_parameter_set_id
    const chromaFormatIdc = br.ue();
    if (chromaFormatIdc === 3) br.u(1); // separate_colour_plane_flag
    const w = br.ue(); // pic_width_in_luma_samples
    const h = br.ue(); // pic_height_in_luma_samples
    if (w <= 0 || h <= 0) return null;
    return { w, h };
  } catch {
    return null;
  }
}

// Extract SPS coded dimensions from an `hvcC` (HEVCDecoderConfigurationRecord). numOfArrays is
// at fixed byte 22 of the record; each array is [1 byte: completeness+NAL_unit_type(6)] then
// numNalus(u16), then per-NALU nalUnitLength(u16) + bytes. NAL_unit_type 33 == SPS.
function spsDimensionsFromHvcC(bytes: Buffer, start: number, end: number): Array<{ w: number; h: number }> {
  const dims: Array<{ w: number; h: number }> = [];
  try {
    let p = start + 22;
    if (p + 1 > end) return dims;
    const numArrays = bytes[p];
    p += 1;
    for (let a = 0; a < numArrays; a++) {
      if (p + 3 > end) return dims;
      const nalType = bytes[p] & 0x3f;
      p += 1;
      const numNalus = bytes.readUInt16BE(p);
      p += 2;
      for (let n = 0; n < numNalus; n++) {
        if (p + 2 > end) return dims;
        const nalLen = bytes.readUInt16BE(p);
        p += 2;
        if (p + nalLen > end) return dims;
        if (nalType === 33) {
          const d = parseSpsDimensions(bytes.subarray(p, p + nalLen));
          if (d) dims.push(d);
        }
        p += nalLen;
      }
    }
  } catch {
    // fall through: return whatever we parsed (uncertainty => pass)
  }
  return dims;
}

// Layer A entry point. Returns true only on positive detection of over-budget or
// grossly-mismatched coded dimensions; false on any parse uncertainty (fail OPEN — Layer C
// bounds it). Wired into normalizeUploadBytes AFTER the existing ispe gate.
export function heicCodedPixelsExceedBudget(bytes: Buffer): boolean {
  try {
    const ipco = findIpcoRange(bytes);
    if (!ipco) return false;
    const children = iterateBoxes(bytes, ipco.start, ipco.end);
    const ispes = children
      .filter((c) => c.type === "ispe" && c.end - c.start >= 12)
      .map((c) => ({ w: bytes.readUInt32BE(c.start + 4), h: bytes.readUInt32BE(c.start + 8) }));
    const spsDims: Array<{ w: number; h: number }> = [];
    for (const h of children.filter((c) => c.type === "hvcC")) {
      spsDims.push(...spsDimensionsFromHvcC(bytes, h.start, h.end));
    }

    // Budget check: any successfully-parsed SPS over the pixel budget is a positive reject.
    for (const { w, h } of spsDims) {
      if (w * h > MAX_IMAGE_PIXELS) return true;
    }

    // Mismatch check: only with a confident 1:1 pairing (exactly one ispe, exactly one SPS).
    // Coded dims round UP to the coding-tree-block grid, so a legit SPS is >= ispe and within
    // 63 px per side. SPS smaller than display, or over-declaring by >= 64 px, is hostile.
    if (ispes.length === 1 && spsDims.length === 1) {
      const ispe = ispes[0];
      const sps = spsDims[0];
      if (sps.w < ispe.w || sps.h < ispe.h) return true;
      if (sps.w - ispe.w >= 64 || sps.h - ispe.h >= 64) return true;
    }

    // Grid geometry (best-effort): only reject on a positively-parsed, over-budget grid canvas.
    if (heicGridExceedsBudget(bytes)) return true;

    return false;
  } catch {
    return false; // any unexpected failure => pass (Layer C bounds it)
  }
}

// Best-effort grid-canvas check. A `grid` derived item's payload declares the stitched output
// canvas (rows/cols + output_width/height). We only act when we can CONFIDENTLY identify a grid
// item (an `infe` of item_type "grid") AND cleanly read its payload from `idat`; otherwise pass.
// The canvas `ispe` is already covered by maxHeicDeclaredPixels, so this only adds value against
// a grid whose payload declares an over-budget canvas — and Layer C contains it regardless, so
// false-positive avoidance (never reject a real photo) dominates: any uncertainty returns false.
function heicGridExceedsBudget(bytes: Buffer): boolean {
  try {
    const top = iterateBoxes(bytes, 0, bytes.length);
    const meta = top.find((b) => b.type === "meta");
    if (!meta) return false;
    const metaChildren = iterateBoxes(bytes, meta.start + 4, meta.end);
    const iinf = metaChildren.find((b) => b.type === "iinf");
    if (!iinf) return false;
    // iinf is a FullBox; entry_count follows (u16 for version 0), then infe children. We don't
    // need the count — just scan for an infe declaring item_type "grid".
    let hasGrid = false;
    for (const infe of iterateBoxes(bytes, iinf.start + 4 + 2, iinf.end)) {
      if (infe.type !== "infe") continue;
      // infe payload: version(u8) flags(3) ... For v2/v3 the item_type 4cc sits near the end of
      // the entry; scan the whole entry for the literal "grid" 4cc rather than decoding every
      // version's variable layout (a false negative here just means "pass", which is safe).
      if (bytes.toString("latin1", infe.start, infe.end).includes("grid")) hasGrid = true;
    }
    if (!hasGrid) return false;

    const idat = metaChildren.find((b) => b.type === "idat");
    if (!idat || idat.end - idat.start < 8) return false;
    let p = idat.start;
    p += 1; // version
    const flags = bytes[p];
    p += 1;
    p += 1; // rows_minus_one
    p += 1; // columns_minus_one
    const wide = (flags & 1) === 1; // bit 0: output dims are u32 rather than u16
    const need = wide ? 8 : 4;
    if (p + need > idat.end) return false;
    const outW = wide ? bytes.readUInt32BE(p) : bytes.readUInt16BE(p);
    const outH = wide ? bytes.readUInt32BE(p + (wide ? 4 : 2)) : bytes.readUInt16BE(p + 2);
    if (outW > 0 && outH > 0 && outW * outH > MAX_IMAGE_PIXELS) return true;
    return false;
  } catch {
    return false;
  }
}

// HEIC→JPEG conversion + downscaling shared by any upload pipeline that stores photos
// (receipts, banking cheque images). `ext` is the target extension from
// extensionForUploadType (".pdf" is left untouched — no image processing applies).
export async function normalizeUploadBytes(contentType: string, bytes: Buffer, ext: string): Promise<Buffer> {
  let out = bytes;
  if (contentType === "image/heic" || contentType === "image/heif") {
    // H8: reject before ever calling heic-convert/libheif — see maxHeicDeclaredPixels for
    // why `null` (couldn't determine) is rejected exactly like an over-budget result.
    const declaredPixels = maxHeicDeclaredPixels(out);
    if (declaredPixels === null || declaredPixels > MAX_IMAGE_PIXELS) {
      throw new Error(`HEIC image exceeds the allowed pixel budget (max ${MAX_IMAGE_PIXELS} px)`);
    }
    // Layer A (positive-detection early-out): reject an SPS/grid that positively over-declares
    // or grossly mismatches the ispe, before spawning a child. Fail OPEN on any uncertainty.
    if (heicCodedPixelsExceedBudget(out)) {
      throw new Error(`HEIC image exceeds the allowed pixel budget (max ${MAX_IMAGE_PIXELS} px)`);
    }
    // Layer C: decode in a bounded, killable child process (semaphore + SIGKILL timeout).
    out = await heicDecodeToJpeg(bytes);
  }
  if (ext === ".pdf") {
    // L10: the intake pipeline routes purely on the attacker-declared Content-Type — verify
    // the bytes actually start with the PDF magic string before ever storing them, rather
    // than trusting `application/pdf` at face value.
    if (!out.subarray(0, 5).equals(Buffer.from("%PDF-", "ascii"))) {
      throw new Error("invalid PDF: missing %PDF- magic bytes");
    }
  } else {
    const img = sharp(out, { failOn: "error" });
    const meta = await img.metadata();
    if ((meta.width ?? 0) > MAX_EDGE || (meta.height ?? 0) > MAX_EDGE) {
      out = await img.resize({ width: MAX_EDGE, height: MAX_EDGE, fit: "inside" }).toBuffer();
    }
  }
  return out;
}

export function receiptsDir(): string {
  return path.resolve(process.env.RECEIPTS_DIR ?? "./data/receipts");
}

export async function storeReceiptUpload(
  userId: string,
  file: { name: string; type: string; bytes: Buffer }
): Promise<{ absolutePath: string; storedName: string }> {
  assertUploadSizeOk(file.bytes);
  const ext = extensionForUploadType(file.type);
  if (!ext) throw new Error(`unsupported file type: ${file.type || "unknown"}`);

  const bytes = await normalizeUploadBytes(file.type, file.bytes, ext);

  const storedName = `${crypto.randomUUID()}${ext}`;
  const userDir = path.join(receiptsDir(), path.basename(userId));
  const absolutePath = path.join(userDir, storedName);
  const containingDir = receiptsDir() + path.sep;
  if (!absolutePath.startsWith(containingDir)) throw new Error("invalid storage path");
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(absolutePath, bytes);
  return { absolutePath, storedName };
}

// Owner can always view their own receipt; FINANCE/ADMIN can view any.
// AUDITOR is NOT granted here — an auditor's mandate is strictly "decided reports"
// (Plan 8 Task 3), so a blanket role-wide grant would let an auditor read anyone's
// still-in-progress DRAFT/unfiled receipt via a raw receipt UUID, well outside that
// mandate. See `canAccessReceiptAsAuditor` below for the correctly scoped widening.
// Callers should map a `false` result to a 404 (not 403) so receipt
// existence isn't leaked to unauthorized users.
export function canAccessReceipt(ownerId: string, actor: { id: string; role: string }): boolean {
  return ownerId === actor.id || actor.role === "FINANCE" || actor.role === "ADMIN";
}

// A filed receipt's resolved approver (the owner's manager, or the FINANCE fallback for
// manager-less owners — same contract as `resolveApprovers`) also needs to view the
// receipt image/details to review it in Approvals, even though they aren't the owner and
// may not be FINANCE/ADMIN. An unfiled receipt (`reportId: null`) has no approver context,
// so this is always false for it. Callers should still fall back to `canAccessReceipt`
// first — this only widens access for the approver case.
export async function canAccessReceiptAsApprover(
  actor: { id: string; role: string },
  receipt: { ownerId: string; reportId: string | null }
): Promise<boolean> {
  if (!receipt.reportId) return false;

  const report = await db.expenseReport.findUnique({
    where: { id: receipt.reportId },
    select: { status: true, firstApprovedById: true },
  });
  // L2 (Plan 23 batch 5): a DRAFT report (receipts filed but not yet submitted) is still the
  // owner's private in-progress work — the resolved approver only gets read access once it's
  // actually been submitted, mirroring getReportForUser's isDirectApprover gate
  // (src/lib/reports.ts). Fetched up front (not just for the second-approver branch, as
  // before this fix) so this gate applies uniformly to both the direct-approver and
  // second-approver checks below.
  if (!report || report.status === ReportStatus.DRAFT) return false;

  const approvers = await resolveApprovers(receipt.ownerId);
  if (approvers.some((a) => a.id === actor.id)) return true;

  // Plan 14 (dual approval) fix round 1: a pending-second report's resolved SECOND approver
  // (grand-manager, or the FINANCE fallback — see resolveSecondApprovers) also needs to view
  // the receipt image to review it in Approvals, mirroring getReportForUser's own
  // isSecondApprover grant (src/lib/reports.ts) — without this, a grand-manager who can open
  // the approval detail page still can't see any receipt evidence on it. Scoped tightly to
  // the pending-second window itself (status still SUBMITTED and a first approval recorded).
  if (report.status === ReportStatus.SUBMITTED && report.firstApprovedById) {
    const secondApprovers = await resolveSecondApprovers(receipt.ownerId, report.firstApprovedById);
    return secondApprovers.some((a) => a.id === actor.id);
  }
  return false;
}

// AUDITOR's read grant, correctly scoped to the audit mandate (Plan 8 Task 3): only a
// receipt attached to a DECIDED report (APPROVED or REJECTED) is readable - an unfiled
// receipt (`reportId: null`) or one still on a DRAFT/SUBMITTED report is in-progress
// employee work that was never part of a decided report, and must stay out of reach even
// though the caller holds a raw receipt UUID. Non-AUDITOR actors always get `false` here -
// callers should fall back to `canAccessReceipt` first, same contract as
// `canAccessReceiptAsApprover`.
export async function canAccessReceiptAsAuditor(
  actor: { id: string; role: string },
  receipt: { reportId: string | null }
): Promise<boolean> {
  if (actor.role !== "AUDITOR" || !receipt.reportId) return false;
  const report = await db.expenseReport.findUnique({ where: { id: receipt.reportId }, select: { status: true } });
  return report?.status === ReportStatus.APPROVED || report?.status === ReportStatus.REJECTED;
}

export async function createReceiptFromUpload(
  userId: string,
  file: { name: string; type: string; bytes: Buffer },
  source: ReceiptSource = ReceiptSource.WEB
): Promise<Receipt> {
  const { absolutePath } = await storeReceiptUpload(userId, file);
  const entityId = await defaultEntityId();
  const receipt = await db.receipt.create({
    data: { ownerId: userId, imagePath: absolutePath, source, entityId },
  });
  await enqueueScanReceipt(receipt.id);
  return receipt;
}

// Plan 16 Task 2: same directory layout/naming convention as storeReceiptUpload, but for a
// forwarded email's body text rather than an image/PDF file — deliberately NOT threaded
// through the ALLOWED map / isAllowedUploadType (`.txt` is not, and must never become, an
// accepted web/Twilio upload type; this is an email-intake-only path with its own entry
// point below).
function storeReceiptText(userId: string, text: string): { absolutePath: string; storedName: string } {
  const storedName = `${crypto.randomUUID()}.txt`;
  const userDir = path.join(receiptsDir(), path.basename(userId));
  const absolutePath = path.join(userDir, storedName);
  const containingDir = receiptsDir() + path.sep;
  if (!absolutePath.startsWith(containingDir)) throw new Error("invalid storage path");
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(absolutePath, text, "utf-8");
  return { absolutePath, storedName };
}

// Email-intake-only sibling of createReceiptFromUpload (Plan 16 Task 2): stores a forwarded
// message's already-HTML-stripped body text as a `.txt` evidence file, then stamps the
// default entity and enqueues a scan exactly like any other intake path — scanner.ts's
// contentFor sends `.txt` content as a text block rather than an image/document block, but
// everything downstream (schema, retries, sanity checks) is unchanged.
export async function createReceiptFromText(
  userId: string,
  text: string,
  source: ReceiptSource = ReceiptSource.EMAIL
): Promise<Receipt> {
  const { absolutePath } = storeReceiptText(userId, text);
  const entityId = await defaultEntityId();
  const receipt = await db.receipt.create({
    data: { ownerId: userId, imagePath: absolutePath, source, entityId },
  });
  await enqueueScanReceipt(receipt.id);
  return receipt;
}

// Best-effort read of a stored receipt's `.txt` body-text content (Plan 16 Task 2), used by
// every surface that previews a `.txt` receipt as scrollable text instead of an image.
// Returns null (never throws) on any read failure — a receipt whose evidence file went
// missing on disk shouldn't 500 the page it renders on, same precedent as archive.ts's
// missing-image handling.
export function readReceiptText(imagePath: string): string | null {
  try {
    return fs.readFileSync(imagePath, "utf-8");
  } catch {
    return null;
  }
}
