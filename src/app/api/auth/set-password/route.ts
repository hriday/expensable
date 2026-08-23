import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { assertSameOrigin, mutationError, parseJsonBody } from "@/lib/api-route";
import { checkRateLimit } from "@/lib/rate-limit";
import { consumeSetPasswordToken } from "@/lib/auth/password-token";
import { isBootstrapAdmin } from "@/lib/auth/access-gate";
import { assertPasswordPolicy, hashPassword } from "@/lib/auth/passwords";

// Task 8 (pluggable auth, Spec B): the unauthenticated set-password endpoint behind both the
// invite/forgot-password token link AND first-admin bootstrap (no PasswordSetToken row can
// exist yet for the very first admin — there's nobody to have issued one). No
// requireRoleOr403 here by design (the caller isn't signed in yet); the M9 origin check and
// rate limiting are what stand in for auth on this route.

const SET_PASSWORD_LIMIT = 30;
const SET_PASSWORD_WINDOW_SECONDS = 900;

const bodySchema = z
  .object({
    token: z.string().optional(),
    email: z.string().optional(),
    password: z.string(),
  })
  .strict();

function clientIp(req: NextRequest): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

function rateLimited(retryAfterSeconds: number) {
  return NextResponse.json(
    { error: "rate limit exceeded" },
    { status: 429, headers: { "Retry-After": String(Math.max(1, retryAfterSeconds)) } }
  );
}

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;

  const data = await parseJsonBody(req, bodySchema);
  if (data instanceof NextResponse) return data;

  const ipRl = await checkRateLimit(`set-password:ip:${clientIp(req)}`, SET_PASSWORD_LIMIT, SET_PASSWORD_WINDOW_SECONDS);
  if (!ipRl.allowed) return rateLimited(ipRl.retryAfterSeconds);
  if (data.email) {
    const emailRl = await checkRateLimit(
      `set-password:email:${data.email.trim().toLowerCase()}`,
      SET_PASSWORD_LIMIT,
      SET_PASSWORD_WINDOW_SECONDS
    );
    if (!emailRl.allowed) return rateLimited(emailRl.retryAfterSeconds);
  }

  // Check the password policy BEFORE touching any durable state (token usedAt,
  // passwordHash, AuthIdentity). Otherwise a policy-violating submission would burn the
  // single-use token/bootstrap window and force the user to request a new invite/reset link.
  try {
    assertPasswordPolicy(data.password);
  } catch (e) {
    return mutationError(e);
  }

  let userId: string;
  if (data.token) {
    const consumed = await consumeSetPasswordToken(data.token);
    if (!consumed) return NextResponse.json({ error: "invalid or expired token" }, { status: 400 });
    userId = consumed.userId;
  } else {
    // First-admin bootstrap: no token exists yet (nobody could have issued one), so this
    // branch instead re-derives eligibility straight from ADMIN_EMAILS + the user's current
    // state — allowed ONLY for an ADMIN_EMAILS address, with no passwordHash set yet, and no
    // still-valid unused PasswordSetToken outstanding (once one exists, that token — not this
    // branch — is the intended path, closing the bootstrap door behind it).
    if (!data.email) return NextResponse.json({ error: "email required" }, { status: 400 });
    const email = data.email.trim().toLowerCase();
    if (!isBootstrapAdmin(email)) return NextResponse.json({ error: "not eligible for bootstrap" }, { status: 400 });
    const user = await db.user.findUnique({ where: { email } });
    if (!user) return NextResponse.json({ error: "not eligible for bootstrap" }, { status: 400 });
    if (user.passwordHash) return NextResponse.json({ error: "not eligible for bootstrap" }, { status: 400 });
    const outstanding = await db.passwordSetToken.findFirst({
      where: { userId: user.id, usedAt: null, expiresAt: { gt: new Date() } },
    });
    if (outstanding) return NextResponse.json({ error: "not eligible for bootstrap" }, { status: 400 });
    userId = user.id;
  }

  const passwordHash = await hashPassword(data.password);
  await db.user.update({ where: { id: userId }, data: { passwordHash } });
  // Idempotent: upsert on the (provider, subject) unique pair rather than create-catch-P2002.
  await db.authIdentity.upsert({
    where: { provider_subject: { provider: "password", subject: userId } },
    create: { userId, provider: "password", subject: userId },
    update: {},
  });

  return NextResponse.json({ ok: true });
}
