import { describe, it, expect, vi, beforeEach } from "vitest";
import { z } from "zod";
import { NextResponse } from "next/server";
import { ForbiddenError, type SessionUser } from "@/lib/authz";

// Mock only requireRole; keep ForbiddenError (and the rest) real so `instanceof` holds.
const requireRole = vi.fn();
vi.mock("@/lib/authz", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/authz")>();
  return { ...actual, requireRole: (...roles: string[]) => requireRole(...roles) };
});

import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

const actor: SessionUser = { id: "u1", role: "ADMIN", name: "A", email: "a@example.com" };

function jsonRequest(body: unknown, { malformed = false } = {}) {
  return {
    json: () => (malformed ? Promise.reject(new Error("bad json")) : Promise.resolve(body)),
  } as unknown as Parameters<typeof parseJsonBody>[0];
}

beforeEach(() => {
  requireRole.mockReset();
});

describe("requireRoleOr403", () => {
  it("passes the actor through on success", async () => {
    requireRole.mockResolvedValue(actor);
    const result = await requireRoleOr403("ADMIN");
    expect(result).toBe(actor);
    expect(requireRole).toHaveBeenCalledWith("ADMIN");
  });

  it("returns a 403 Response on ForbiddenError", async () => {
    requireRole.mockRejectedValue(new ForbiddenError("nope"));
    const result = await requireRoleOr403("ADMIN");
    expect(result).toBeInstanceOf(NextResponse);
    const res = result as NextResponse;
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });

  it("rethrows non-Forbidden errors", async () => {
    requireRole.mockRejectedValue(new Error("boom"));
    await expect(requireRoleOr403("ADMIN")).rejects.toThrow("boom");
  });
});

describe("parseJsonBody", () => {
  const schema = z.object({ name: z.string().min(1) });

  it("returns the parsed data on success", async () => {
    const result = await parseJsonBody(jsonRequest({ name: "ok" }), schema);
    expect(result).toEqual({ name: "ok" });
  });

  it("returns 400 on a null / malformed body", async () => {
    const result = await parseJsonBody(jsonRequest(null, { malformed: true }), schema);
    expect(result).toBeInstanceOf(NextResponse);
    const res = result as NextResponse;
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "invalid JSON body" });
  });

  it("returns 400 with the zod message on schema failure", async () => {
    const result = await parseJsonBody(jsonRequest({ name: "" }), schema);
    expect(result).toBeInstanceOf(NextResponse);
    const res = result as NextResponse;
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(typeof body.error).toBe("string");
    expect(body.error.length).toBeGreaterThan(0);
  });
});

describe("assertSameOrigin (M9 CSRF/origin check)", () => {
  const APP = "https://expense.company.com";
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV, APP_URL: APP };
  });

  function req(method: string, headers: Record<string, string> = {}) {
    return new Request(`${APP}/api/anything`, { method, headers });
  }

  it("passes a same-origin state-changing POST (returns null)", () => {
    expect(assertSameOrigin(req("POST", { origin: APP }))).toBeNull();
  });

  it("rejects a cross-origin POST with a generic 403", async () => {
    const res = assertSameOrigin(req("POST", { origin: "https://evil.example" }));
    expect(res).toBeInstanceOf(NextResponse);
    expect(res!.status).toBe(403);
    expect(await res!.json()).toEqual({ error: "origin not allowed" });
  });

  it("rejects a state-changing POST with NO Origin header (403)", () => {
    const res = assertSameOrigin(req("POST"));
    expect(res).toBeInstanceOf(NextResponse);
    expect(res!.status).toBe(403);
  });

  it("accepts a missing Origin when a matching Referer origin is present", () => {
    expect(assertSameOrigin(req("POST", { referer: `${APP}/some/page` }))).toBeNull();
  });

  it("rejects a missing Origin with a cross-origin Referer", () => {
    expect(assertSameOrigin(req("POST", { referer: "https://evil.example/x" }))!.status).toBe(403);
  });

  it("compares origin only, ignoring path/query differences", () => {
    expect(assertSameOrigin(req("PATCH", { origin: APP }))).toBeNull();
  });

  it("skips GET/HEAD entirely (no origin required)", () => {
    expect(assertSameOrigin(req("GET", { origin: "https://evil.example" }))).toBeNull();
    expect(assertSameOrigin(req("HEAD"))).toBeNull();
  });

  it("enforces on PUT, PATCH, and DELETE", () => {
    for (const m of ["PUT", "PATCH", "DELETE"]) {
      expect(assertSameOrigin(req(m, { origin: "https://evil.example" }))!.status).toBe(403);
    }
  });

  it("falls back to AUTH_URL when APP_URL is unset", () => {
    delete process.env.APP_URL;
    process.env.AUTH_URL = APP;
    expect(assertSameOrigin(req("POST", { origin: APP }))).toBeNull();
    expect(assertSameOrigin(req("POST", { origin: "https://evil.example" }))!.status).toBe(403);
  });

  it("rejects a malformed Origin header", () => {
    expect(assertSameOrigin(req("POST", { origin: "not a url" }))!.status).toBe(403);
  });
});

describe("mutationError", () => {
  it("defaults to 400 for a thrown Error", async () => {
    const res = mutationError(new Error("bad value"));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "bad value" });
  });

  it("maps /not found/ to 404 only when mapNotFound is true", async () => {
    const mapped = mutationError(new Error("thing not found"), { mapNotFound: true });
    expect(mapped.status).toBe(404);

    const notMapped = mutationError(new Error("thing not found"));
    expect(notMapped.status).toBe(400);
  });

  it("uses the fallback message for non-Error throws", async () => {
    const res = mutationError("weird", { fallback: "create failed" });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "create failed" });
  });

  it("uses 'request failed' when no fallback is given for a non-Error throw", async () => {
    const res = mutationError(null);
    expect(await res.json()).toEqual({ error: "request failed" });
  });
});
