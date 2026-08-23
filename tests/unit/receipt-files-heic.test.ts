import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";

// H8 (HEIC decompression bomb): the real decode now runs in a killable child process via
// `@/lib/heic-decode` (Plan 23 batch 3b). Mocked here so these tests never spawn a child or
// invoke libheif — irrelevant to what's being proven: the pixel-budget gate must run and reject
// BEFORE heicDecodeToJpeg is ever called at all. `vi.hoisted` since `vi.mock` factories are
// themselves hoisted above regular top-level `const`s.
const { heicDecodeMock } = vi.hoisted(() => ({ heicDecodeMock: vi.fn() }));
vi.mock("@/lib/heic-decode", () => ({ heicDecodeToJpeg: heicDecodeMock }));

import { maxHeicDeclaredPixels, normalizeUploadBytes, MAX_IMAGE_PIXELS } from "@/lib/receipt-files";

// --- Synthetic ISO-BMFF (HEIF) box builders -------------------------------------------
// Minimal hand-built container matching the real box hierarchy heic-convert's own
// `isHeic()`-gated decoder relies on (ftyp, then meta > iprp > ipco > ispe*) - just enough
// structure for maxHeicDeclaredPixels's box walk to find the `ispe` box(es), without any
// real image/codec payload (this function never touches codec data at all).

function box(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.length, 0);
  header.write(type, 4, 4, "latin1");
  return Buffer.concat([header, payload]);
}

function fullBoxPayload(rest: Buffer): Buffer {
  return Buffer.concat([Buffer.alloc(4), rest]); // version=0, flags=0
}

function ispeBox(width: number, height: number): Buffer {
  const dims = Buffer.alloc(8);
  dims.writeUInt32BE(width, 0);
  dims.writeUInt32BE(height, 4);
  return box("ispe", fullBoxPayload(dims));
}

function heicContainer(ispeBoxes: Buffer[]): Buffer {
  const ipco = box("ipco", Buffer.concat(ispeBoxes));
  const iprp = box("iprp", ipco);
  const meta = box("meta", fullBoxPayload(iprp));
  const ftyp = box("ftyp", Buffer.from("heic\0\0\0\0heic", "latin1"));
  return Buffer.concat([ftyp, meta]);
}

beforeEach(() => {
  heicDecodeMock.mockReset();
});

describe("maxHeicDeclaredPixels (ispe box parser)", () => {
  it("reads declared width*height from a single ispe box", () => {
    const bytes = heicContainer([ispeBox(100, 200)]);
    expect(maxHeicDeclaredPixels(bytes)).toBe(100 * 200);
  });

  it("returns the MAX across multiple ispe boxes (e.g. thumbnail + primary image)", () => {
    const bytes = heicContainer([ispeBox(60, 40), ispeBox(4000, 3000)]);
    expect(maxHeicDeclaredPixels(bytes)).toBe(4000 * 3000);
  });

  it("detects a bomb-sized declared dimension (20000x20000)", () => {
    const bytes = heicContainer([ispeBox(20000, 20000)]);
    expect(maxHeicDeclaredPixels(bytes)).toBe(400_000_000);
    expect(maxHeicDeclaredPixels(bytes)!).toBeGreaterThan(MAX_IMAGE_PIXELS);
  });

  it("returns null (not 0) when the file has no meta/iprp/ipco/ispe structure at all", () => {
    expect(maxHeicDeclaredPixels(Buffer.from("not a heic container at all, just text"))).toBeNull();
  });

  it("returns null on a truncated/malformed box header rather than throwing", () => {
    // Declares a box of size 100 but the buffer is only 12 bytes long.
    const truncated = Buffer.alloc(12);
    truncated.writeUInt32BE(100, 0);
    truncated.write("meta", 4, 4, "latin1");
    expect(() => maxHeicDeclaredPixels(truncated)).not.toThrow();
    expect(maxHeicDeclaredPixels(truncated)).toBeNull();
  });

  it("returns null when meta has no iprp/ipco/ispe children", () => {
    const meta = box("meta", fullBoxPayload(box("hdlr", Buffer.from("whatever"))));
    const bytes = Buffer.concat([box("ftyp", Buffer.from("heic\0\0\0\0heic", "latin1")), meta]);
    expect(maxHeicDeclaredPixels(bytes)).toBeNull();
  });
});

describe("normalizeUploadBytes: HEIC pixel-cap gate (H8)", () => {
  it("rejects a HEIC declaring dimensions over MAX_IMAGE_PIXELS WITHOUT ever calling heic-convert", async () => {
    const bomb = heicContainer([ispeBox(20000, 20000)]); // 400,000,000 px >> 50MP cap
    await expect(normalizeUploadBytes("image/heic", bomb, ".jpg")).rejects.toThrow(/pixel budget/);
    expect(heicDecodeMock).not.toHaveBeenCalled();
  });

  it("rejects a HEIC/HEIF whose ispe can't be determined (fail-closed on null), without calling heic-convert", async () => {
    const bogus = Buffer.from("HEIC-shaped garbage with no real box structure");
    await expect(normalizeUploadBytes("image/heif", bogus, ".jpg")).rejects.toThrow(/pixel budget/);
    expect(heicDecodeMock).not.toHaveBeenCalled();
  });

  it("proceeds to heic-convert for a HEIC declaring dimensions within budget", async () => {
    const small = heicContainer([ispeBox(1200, 800)]); // 960,000 px, well under the cap
    // A real (tiny) PNG, so the post-"conversion" sharp metadata/resize step downstream of
    // heic-convert has genuine image bytes to work with - only the ispe pixel-cap gate
    // itself is under test here, not sharp's own handling of heic-convert's real output.
    const realTinyImage = fs.readFileSync(path.join(__dirname, "fixture-1px.png"));
    heicDecodeMock.mockResolvedValue(realTinyImage);

    const out = await normalizeUploadBytes("image/heic", small, ".jpg");

    expect(heicDecodeMock).toHaveBeenCalledTimes(1);
    expect(out.length).toBeGreaterThan(0);
  });
});
