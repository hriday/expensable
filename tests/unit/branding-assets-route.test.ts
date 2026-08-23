import { describe, it, expect } from "vitest";
import { NextRequest } from "next/server";
import { GET } from "@/app/branding-assets/[asset]/route";

// L6 (Plan 23 batch 7): an unknown asset key that happens to be an Object.prototype property
// (`constructor`, `__proto__`, `toString`) must 404 cleanly, not 500 via a prototype-chain hit.
function req() {
  return new NextRequest("https://app.example/branding-assets/constructor");
}

describe("GET /branding-assets/[asset] (L6 prototype safety)", () => {
  for (const asset of ["constructor", "__proto__", "toString"]) {
    it(`returns 404 (not 500) for the prototype key "${asset}"`, async () => {
      const res = await GET(req(), { params: Promise.resolve({ asset }) });
      expect(res.status).toBe(404);
    });
  }
});
