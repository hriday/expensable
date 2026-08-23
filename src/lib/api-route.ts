import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireRole, ForbiddenError, type RoleString, type SessionUser } from "@/lib/authz";

const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The app's own origin (scheme+host+port), from APP_URL (falling back to AUTH_URL), or null. */
function appOrigin(): string | null {
  const base = process.env.APP_URL ?? process.env.AUTH_URL;
  if (!base) return null;
  try {
    return new URL(base).origin;
  } catch {
    return null;
  }
}

/**
 * M9 (CSRF / origin check, Plan 23 batch 7): defense against a same-site sibling subdomain
 * (XSS/takeover on `*.company.com`) driving our state-changing routes — the Auth.js
 * `SameSite=Lax` cookie alone does not stop a same-site cross-origin POST.
 *
 * Returns a 403 `NextResponse` to return as-is when the request must be rejected, or `null`
 * when it may proceed. Enforced ONLY for state-changing methods (POST/PUT/PATCH/DELETE);
 * GET/HEAD skip. A same-site browser form/fetch always sends `Origin` on these methods, so a
 * MISSING Origin is treated as suspicious and rejected (with a matching `Referer` origin
 * accepted as a fallback before rejecting). This check is INDEPENDENT of auth/role and must
 * run as the first line of every mutating handler.
 *
 * EXEMPT: Auth.js internal routes (`/api/auth/**`) and signature/secret-authenticated
 * webhooks with no browser Origin (the Twilio inbound SMS route) — those are never wired to
 * call this.
 */
export function assertSameOrigin(req: Request): NextResponse | null {
  if (!MUTATING_METHODS.has(req.method)) return null;
  const expected = appOrigin();
  const forbid = () => NextResponse.json({ error: "origin not allowed" }, { status: 403 });

  const originHeader = req.headers.get("origin");
  if (originHeader) {
    try {
      if (new URL(originHeader).origin === expected) return null;
    } catch {
      /* malformed Origin — fall through to reject */
    }
    return forbid();
  }

  // Origin missing on a state-changing request: accept only a matching Referer origin,
  // otherwise reject (default posture is reject-on-missing).
  const referer = req.headers.get("referer");
  if (referer) {
    try {
      if (new URL(referer).origin === expected) return null;
    } catch {
      /* malformed Referer — fall through to reject */
    }
  }
  return forbid();
}

/** Resolve the session actor for a role-gated route, or a 403 Response to return as-is. */
export async function requireRoleOr403(...roles: RoleString[]): Promise<SessionUser | NextResponse> {
  try {
    return await requireRole(...roles);
  } catch (e) {
    if (e instanceof ForbiddenError) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    throw e;
  }
}

/** Parse+validate a JSON body, or return the matching 400 Response. */
export async function parseJsonBody<T>(req: NextRequest, schema: z.ZodType<T>): Promise<T | NextResponse> {
  const body = await req.json().catch(() => null);
  if (body === null) return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });
  const parsed = schema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });
  return parsed.data;
}

/** Map a thrown mutation error into the house 400/404 JSON convention.
 *  mapNotFound defaults to FALSE — pass true ONLY for routes that currently return 404 on /not found/. */
export function mutationError(e: unknown, opts?: { mapNotFound?: boolean; fallback?: string }): NextResponse {
  const message = e instanceof Error ? e.message : (opts?.fallback ?? "request failed");
  const status = opts?.mapNotFound && /not found/i.test(message) ? 404 : 400;
  return NextResponse.json({ error: message }, { status });
}
