import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { assertSameOrigin, parseJsonBody } from "@/lib/api-route";
import { checkRateLimit } from "@/lib/rate-limit";
import { issueSetPasswordToken } from "@/lib/auth/password-token";
import { sendEmail } from "@/lib/email/smtp2go";

// Task 8 (pluggable auth, Spec B): unauthenticated "forgot password" endpoint. Enumeration-
// safe by construction — the response is IDENTICAL (200, same body) whether or not the email
// belongs to a real account, so an attacker can't use this to discover which addresses have
// accounts. Only the found-user branch issues a token + sends mail; both branches return the
// same thing.

const FORGOT_PASSWORD_LIMIT = 20;
const FORGOT_PASSWORD_WINDOW_SECONDS = 900;
const SET_PASSWORD_TTL_MINUTES = 60;

const bodySchema = z.object({ email: z.string() }).strict();

function clientIp(req: NextRequest): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
}

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;

  const data = await parseJsonBody(req, bodySchema);
  if (data instanceof NextResponse) return data;

  const email = data.email.trim().toLowerCase();

  const ipRl = await checkRateLimit(`forgot-password:ip:${clientIp(req)}`, FORGOT_PASSWORD_LIMIT, FORGOT_PASSWORD_WINDOW_SECONDS);
  const emailRl = await checkRateLimit(`forgot-password:email:${email}`, FORGOT_PASSWORD_LIMIT, FORGOT_PASSWORD_WINDOW_SECONDS);
  if (!ipRl.allowed || !emailRl.allowed) {
    // Deliberately still the generic body/shape here too — no branch on WHY it was
    // rejected leaks anything an attacker could use.
    return NextResponse.json({ error: "rate limit exceeded" }, { status: 429 });
  }

  const user = await db.user.findUnique({ where: { email } });
  if (user) {
    try {
      const token = await issueSetPasswordToken(user.id, SET_PASSWORD_TTL_MINUTES);
      const base = process.env.APP_URL ?? process.env.AUTH_URL ?? "";
      const link = `${base}/set-password?token=${token}`;
      await sendEmail({
        to: [user.email],
        subject: "Reset your Expensable password",
        html: `<p>We received a request to reset your Expensable password.</p><p><a href="${link}">${link}</a></p><p>This link expires in ${SET_PASSWORD_TTL_MINUTES} minutes. If you didn't request this, you can ignore this email.</p>`,
        text: `We received a request to reset your Expensable password.\n\n${link}\n\nThis link expires in ${SET_PASSWORD_TTL_MINUTES} minutes. If you didn't request this, you can ignore this email.`,
      });
    } catch (e) {
      // Never let a send failure change this endpoint's response shape (enumeration-safety)
      // or bubble a 500 — log and fall through to the same 200 as the unknown-email path.
      console.warn("[forgot-password] sendEmail failed:", e instanceof Error ? e.message : e);
    }
  }

  return NextResponse.json({ ok: true });
}
