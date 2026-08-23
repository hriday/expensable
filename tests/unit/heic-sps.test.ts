import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

import { heicCodedPixelsExceedBudget, MAX_IMAGE_PIXELS } from "@/lib/receipt-files";

// --- Synthetic ISO-BMFF (HEIF) box builders (copied from receipt-files-heic.test.ts) --------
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

// --- HEVC SPS bit writer + NAL/hvcC builders ------------------------------------------------
class BitWriter {
  bits: number[] = [];
  u(n: number, v: number): void {
    for (let i = n - 1; i >= 0; i--) this.bits.push((v >> i) & 1);
  }
  zeros(n: number): void {
    for (let i = 0; i < n; i++) this.bits.push(0);
  }
  ue(v: number): void {
    const code = v + 1;
    const nb = Math.floor(Math.log2(code)) + 1;
    for (let i = 0; i < nb - 1; i++) this.bits.push(0); // leading zeros
    for (let i = nb - 1; i >= 0; i--) this.bits.push((code >> i) & 1);
  }
  bytes(): Buffer {
    const out: number[] = [];
    for (let i = 0; i < this.bits.length; i += 8) {
      let b = 0;
      for (let j = 0; j < 8; j++) b = (b << 1) | (this.bits[i + j] ?? 0);
      out.push(b);
    }
    return Buffer.from(out);
  }
}

// Build a raw SPS NAL (2-byte NAL header + RBSP) for (w,h), sps_max_sub_layers_minus1 = 0.
function buildSpsNal(w: number, h: number): Buffer {
  const bw = new BitWriter();
  bw.u(4, 0); // sps_video_parameter_set_id
  bw.u(3, 0); // sps_max_sub_layers_minus1 = 0
  bw.u(1, 0); // sps_temporal_id_nesting_flag
  bw.zeros(96); // profile_tier_level general layer = 12 bytes
  bw.ue(0); // sps_seq_parameter_set_id
  bw.ue(1); // chroma_format_idc = 1 (4:2:0), != 3 so no separate_colour_plane_flag
  bw.ue(w); // pic_width_in_luma_samples
  bw.ue(h); // pic_height_in_luma_samples
  bw.u(8, 0x80); // rbsp trailing padding (a stop-ish byte so the last real bits are byte-safe)
  const rbsp = bw.bytes();
  const nalHeader = Buffer.from([0x42, 0x01]); // NAL type 33 (SPS) << 1; parser skips 2 bytes
  return Buffer.concat([nalHeader, rbsp]);
}

// Build a raw SPS NAL with sps_max_sub_layers_minus1 = 1, exercising the sub-layer
// profile/level presence flags + reserved_zero_2bits padding + per-sub-layer profile/level
// skips in profile_tier_level. Both presence flags are set so the 88-bit sub-layer profile and
// 8-bit sub-layer level skips are BOTH taken — the parser must consume exactly these bits or the
// pic_width/height fields that follow will be bit-misaligned (garbage dims).
function buildSpsNalSubLayers(w: number, h: number): Buffer {
  const bw = new BitWriter();
  bw.u(4, 0); // sps_video_parameter_set_id
  bw.u(3, 1); // sps_max_sub_layers_minus1 = 1
  bw.u(1, 0); // sps_temporal_id_nesting_flag
  bw.zeros(96); // profile_tier_level general layer = 12 bytes
  // profile_tier_level sub-layer section for maxSubLayersMinus1 = 1:
  bw.u(1, 1); // sub_layer_profile_present_flag[0] = 1
  bw.u(1, 1); // sub_layer_level_present_flag[0]   = 1
  for (let i = 1; i < 8; i++) bw.u(2, 0); // reserved_zero_2bits for i in [maxSubLayersMinus1, 8)
  bw.zeros(88); // sub_layer profile (present) = 88 bits
  bw.zeros(8); //  sub_layer level   (present) = 8 bits
  bw.ue(0); // sps_seq_parameter_set_id
  bw.ue(1); // chroma_format_idc = 1
  bw.ue(w); // pic_width_in_luma_samples
  bw.ue(h); // pic_height_in_luma_samples
  bw.u(8, 0x80); // rbsp trailing padding
  const rbsp = bw.bytes();
  const nalHeader = Buffer.from([0x42, 0x01]); // NAL type 33 (SPS)
  return Buffer.concat([nalHeader, rbsp]);
}

// Insert HEVC emulation-prevention bytes: a 0x03 before any byte <= 0x03 that follows 00 00.
function insertEmulationPrevention(nal: Buffer): Buffer {
  const out: number[] = [];
  let zeros = 0;
  for (const b of nal) {
    if (zeros >= 2 && b <= 0x03) {
      out.push(0x03);
      zeros = 0;
    }
    out.push(b);
    zeros = b === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(out);
}

// Build an hvcC box carrying a single SPS NAL. numOfArrays at fixed byte 22.
function hvcCBox(spsNal: Buffer): Buffer {
  const head = Buffer.alloc(22); // record fields we don't parse
  const numArrays = Buffer.from([1]);
  const arrHeader = Buffer.alloc(3);
  arrHeader.writeUInt8(33, 0); // array_completeness(1)+reserved(1)+NAL_unit_type(6) = 33 (SPS)
  arrHeader.writeUInt16BE(1, 1); // numNalus = 1
  const nalLen = Buffer.alloc(2);
  nalLen.writeUInt16BE(spsNal.length, 0);
  return box("hvcC", Buffer.concat([head, numArrays, arrHeader, nalLen, spsNal]));
}

function heicContainer(props: Buffer[]): Buffer {
  const ipco = box("ipco", Buffer.concat(props));
  const iprp = box("iprp", ipco);
  const meta = box("meta", fullBoxPayload(iprp));
  const ftyp = box("ftyp", Buffer.from("heic\0\0\0\0heic", "latin1"));
  return Buffer.concat([ftyp, meta]);
}

describe("heicCodedPixelsExceedBudget (Layer A coded-dimension early-out)", () => {
  it("rejects when the SPS declares w*h over MAX_IMAGE_PIXELS", () => {
    const sps = buildSpsNal(20000, 20000); // 400M px >> 50M budget
    const bytes = heicContainer([ispeBox(20000, 20000), hvcCBox(sps)]);
    expect(heicCodedPixelsExceedBudget(bytes)).toBe(true);
  });

  it("passes when SPS dims are within budget and match the ispe", () => {
    const sps = buildSpsNal(4000, 3000); // 12M px, under budget
    const bytes = heicContainer([ispeBox(4000, 3000), hvcCBox(sps)]);
    expect(heicCodedPixelsExceedBudget(bytes)).toBe(false);
  });

  it("passes when SPS is <=63px larger than ispe (legit CTB rounding)", () => {
    const sps = buildSpsNal(4032, 3024); // rounds up from a 4000x3000-ish ispe
    const bytes = heicContainer([ispeBox(4000, 3000), hvcCBox(sps)]);
    expect(heicCodedPixelsExceedBudget(bytes)).toBe(false);
  });

  it("rejects the core bomb case: small ispe (100x100) but huge SPS (20000x20000)", () => {
    const sps = buildSpsNal(20000, 20000);
    const bytes = heicContainer([ispeBox(100, 100), hvcCBox(sps)]);
    expect(heicCodedPixelsExceedBudget(bytes)).toBe(true);
  });

  it("rejects a gross mismatch even when SPS dims are within budget (>= 64px over-declared)", () => {
    // 2000x2000 = 4M px (under budget) but 1900px larger than the 100x100 ispe => mismatch bomb.
    const sps = buildSpsNal(2000, 2000);
    const bytes = heicContainer([ispeBox(100, 100), hvcCBox(sps)]);
    expect(heicCodedPixelsExceedBudget(bytes)).toBe(true);
  });

  it("passes (does not throw) on a malformed/truncated hvcC", () => {
    const truncated = box("hvcC", Buffer.alloc(10)); // fewer than 22 header bytes
    const bytes = heicContainer([ispeBox(1000, 800), truncated]);
    expect(() => heicCodedPixelsExceedBudget(bytes)).not.toThrow();
    expect(heicCodedPixelsExceedBudget(bytes)).toBe(false);
  });

  it("de-escapes emulation-prevention bytes correctly (00 00 03 -> 00 00)", () => {
    // The 96-bit zero profile_tier_level guarantees 00 00 (00) runs, so inserting emulation
    // bytes across the whole RBSP exercises de-escaping right up against the dimension fields.
    const rawMatch = buildSpsNal(2000, 2000);
    const escapedMatch = insertEmulationPrevention(rawMatch);
    expect(escapedMatch.length).toBeGreaterThan(rawMatch.length); // escapes actually inserted

    // If de-escaping is correct, the parser recovers 2000x2000 => matches ispe => PASS.
    const pass = heicContainer([ispeBox(2000, 2000), hvcCBox(escapedMatch)]);
    expect(heicCodedPixelsExceedBudget(pass)).toBe(false);

    // And an escaped huge SPS is still recovered as huge => REJECT (proves dims, not luck).
    const escapedBig = insertEmulationPrevention(buildSpsNal(20000, 20000));
    const reject = heicContainer([ispeBox(20000, 20000), hvcCBox(escapedBig)]);
    expect(heicCodedPixelsExceedBudget(reject)).toBe(true);
  });

  it("reads dims correctly through a sub-layer SPS (sps_max_sub_layers_minus1=1) — over budget rejected", () => {
    // The parser must consume the sub-layer profile/level section (2 + 14 + 88 + 8 = 112 bits)
    // exactly; a wrong skip misaligns pic_width/height and this huge value would not survive.
    const sps = buildSpsNalSubLayers(20000, 20000); // 400M px >> budget
    const bytes = heicContainer([ispeBox(20000, 20000), hvcCBox(sps)]);
    expect(heicCodedPixelsExceedBudget(bytes)).toBe(true);
  });

  it("reads dims correctly through a sub-layer SPS (sps_max_sub_layers_minus1=1) — within budget passes", () => {
    const sps = buildSpsNalSubLayers(4000, 3000); // 12M px, under budget, matches ispe
    const bytes = heicContainer([ispeBox(4000, 3000), hvcCBox(sps)]);
    expect(heicCodedPixelsExceedBudget(bytes)).toBe(false);
  });

  it("passes a container with no hvcC at all (uncertainty => pass)", () => {
    const bytes = heicContainer([ispeBox(1200, 800)]);
    expect(heicCodedPixelsExceedBudget(bytes)).toBe(false);
  });

  // Critical false-positive guard: a REAL HEIC photo must never be rejected.
  const FIXTURE = path.join(__dirname, "..", "fixtures", "receipts", "real-tiny.heic");
  const hasFixture = fs.existsSync(FIXTURE);
  (hasFixture ? it : it.skip)("never rejects a real HEIC fixture (false-positive guard)", () => {
    const bytes = fs.readFileSync(FIXTURE);
    expect(bytes.length).toBeGreaterThan(0);
    expect(bytes.length).toBeLessThan(MAX_IMAGE_PIXELS); // sanity: it's a small file
    expect(heicCodedPixelsExceedBudget(bytes)).toBe(false);
  });
});
