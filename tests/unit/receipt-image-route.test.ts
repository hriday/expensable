import { describe, it, expect, vi, beforeEach } from "vitest";

// L5 (Plan 23 batch 7): the receipt image route must serve bytes with `nosniff` +
// an explicit `Content-Disposition`, and must NEVER resolve `.svg` to `image/svg+xml`
// (the row is deleted). Mock the DB, access checks, and fs so we can exercise the GET
// handler without a real database or disk.

const receipt = { ownerId: "u1", imagePath: "/data/receipts/u1/abc.png", reportId: null };
vi.mock("@/lib/db", () => ({
  db: { receipt: { findUnique: vi.fn(async () => receipt) } },
}));
vi.mock("@/lib/receipt-files", () => ({
  canAccessReceipt: () => true,
  canAccessReceiptAsApprover: async () => false,
  canAccessReceiptAsAuditor: async () => false,
}));
vi.mock("node:fs", () => ({
  default: { existsSync: () => true, readFileSync: () => Buffer.from("fakeimagebytes") },
}));

import { auth } from "@/auth";
import { db } from "@/lib/db";
import { GET } from "@/app/api/receipts/[id]/image/route";
import { NextRequest } from "next/server";

const params = { params: Promise.resolve({ id: "r1" }) };
function req() {
  return new NextRequest("https://app.example/api/receipts/r1/image");
}

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue({ user: { id: "u1", role: "EMPLOYEE" } } as never);
  vi.mocked(db.receipt.findUnique).mockResolvedValue(receipt as never);
});

describe("GET /api/receipts/[id]/image (L5 headers + no svg)", () => {
  it("serves a png with nosniff and an explicit Content-Disposition", async () => {
    const res = await GET(req(), params);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Content-Disposition")).toContain("inline");
    expect(res.headers.get("Content-Disposition")).toContain("abc.png");
  });

  it("never resolves a .svg path to image/svg+xml (dead row removed)", async () => {
    vi.mocked(db.receipt.findUnique).mockResolvedValue({ ...receipt, imagePath: "/data/receipts/u1/x.svg" } as never);
    const res = await GET(req(), params);
    expect(res.headers.get("Content-Type")).not.toBe("image/svg+xml");
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});
