import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

// @/auth is globally mocked in tests/vitest.setup.ts (auth = vi.fn()). The origin check runs
// as the FIRST line of the handler, BEFORE auth() — so a cross-origin/missing-Origin request
// is rejected 403 without auth ever being consulted, and a same-origin request falls through
// to the (unauthenticated, mocked) auth() and yields 401. That ordering is exactly what these
// tests pin on a real wired route.
import { auth } from "@/auth";
import { POST as submitReport } from "@/app/api/reports/[id]/submit/route";

const APP = "https://expense.company.com";

function req(headers: Record<string, string> = {}) {
  return new NextRequest(`${APP}/api/reports/r1/submit`, { method: "POST", headers });
}
const params = { params: Promise.resolve({ id: "r1" }) };

beforeEach(() => {
  process.env.APP_URL = APP;
  vi.mocked(auth).mockReset();
  vi.mocked(auth).mockResolvedValue(undefined as never);
});

describe("origin check wired on a real mutating route (POST /api/reports/[id]/submit)", () => {
  it("rejects a cross-origin POST with 403 before auth is consulted", async () => {
    const res = await submitReport(req({ origin: "https://evil.example" }), params);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "origin not allowed" });
    expect(auth).not.toHaveBeenCalled();
  });

  it("rejects a missing-Origin POST with 403 before auth is consulted", async () => {
    const res = await submitReport(req(), params);
    expect(res.status).toBe(403);
    expect(auth).not.toHaveBeenCalled();
  });

  it("lets a same-origin POST through the origin check (then hits auth -> 401)", async () => {
    const res = await submitReport(req({ origin: APP }), params);
    expect(res.status).toBe(401);
    expect(auth).toHaveBeenCalled();
  });
});
