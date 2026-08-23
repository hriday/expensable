import crypto from "node:crypto";
import { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { sendSms } from "@/lib/sms";
import { checkRateLimit } from "@/lib/rate-limit";

const CODE_EXPIRY_MINUTES = 10;
const MAX_ATTEMPTS = 5;

// M1: SMS pumping — every startPhoneVerification call sent a fresh SMS with no throttle.
// Cooldown mirrors the email path's row-derived `withinResendCooldown` (testable by
// backdating `createdAt`, no clock mocking needed); the daily cap is Redis-backed like the
// alternate-email cap since there's no natural per-day row to count against.
export const PHONE_RESEND_COOLDOWN_SECONDS = 60;
export const PHONE_DAILY_LIMIT = 5;

/**
 * Normalizes a user-entered phone number to E.164.
 *
 * Rules (per plan Global Constraints): strip spaces/dashes/parens; a leading `+`
 * is passed through (other separators are still stripped); a bare 10-digit North
 * American number gets `+1` prepended. Anything else throws /invalid phone/.
 */
export function normalizePhone(input: string): string {
  if (typeof input !== "string") throw new Error("invalid phone number");

  const stripped = input.trim().replace(/[\s\-()]/g, "");

  if (stripped.startsWith("+")) {
    if (!/^\+[1-9]\d{7,14}$/.test(stripped)) throw new Error("invalid phone number");
    return stripped;
  }

  const digits = stripped.replace(/\D/g, "");
  if (/^\d{10}$/.test(digits)) return `+1${digits}`;

  throw new Error("invalid phone number");
}

function generateCode(): string {
  return crypto.randomInt(0, 1000000).toString().padStart(6, "0");
}

/** True while a prior pending row for this user was created within PHONE_RESEND_COOLDOWN_SECONDS. */
function withinResendCooldown(row: { createdAt: Date }, now = new Date()): boolean {
  return now.getTime() - row.createdAt.getTime() < PHONE_RESEND_COOLDOWN_SECONDS * 1000;
}

/**
 * Starts (or restarts) phone verification for a user: normalizes the number,
 * rejects claims on a number already confirmed to another user, enforces a
 * 60s resend cooldown and a 5/day cap (M1), replaces any prior pending
 * verification for this user with a fresh 6-digit code, and sends it via
 * SMS. Never returns the code to the caller.
 */
export async function startPhoneVerification(userId: string, rawPhone: string): Promise<void> {
  const phone = normalizePhone(rawPhone);

  const existingOwner = await db.user.findUnique({ where: { phone } });
  if (existingOwner && existingOwner.id !== userId) {
    throw new Error("phone number already registered to another account");
  }

  const existingPending = await db.phoneVerification.findFirst({ where: { userId }, orderBy: { createdAt: "desc" } });
  if (existingPending && withinResendCooldown(existingPending)) {
    throw new Error("please wait a minute before requesting another code");
  }

  const daily = await checkRateLimit(`phone-verify:daily:${userId}`, PHONE_DAILY_LIMIT, 24 * 60 * 60);
  if (!daily.allowed) {
    throw new Error(`daily limit of ${PHONE_DAILY_LIMIT} verification codes reached — try again tomorrow`);
  }

  const code = generateCode();
  const expiresAt = new Date(Date.now() + CODE_EXPIRY_MINUTES * 60_000);

  await db.$transaction([
    db.phoneVerification.deleteMany({ where: { userId } }),
    db.phoneVerification.create({ data: { userId, phone, code, expiresAt } }),
  ]);

  const result = await sendSms(phone, `Your verification code is ${code}`);
  // M7: sendSms() itself now throws in production instead of returning { skipped: true }
  // (see src/lib/sms.ts), so this is unreachable in prod — the NODE_ENV check here is
  // defense in depth against ever printing a live verification code to the container log.
  if (result.skipped && process.env.NODE_ENV !== "production") {
    console.log("[sms skipped] verification code for", phone, "is", code);
  }
}

/**
 * Confirms a pending phone verification code for a user. On success, sets
 * User.phone + phoneVerifiedAt, deletes the pending row, and audits
 * `user.phone_verified`.
 */
export async function confirmPhoneVerification(
  userId: string,
  code: string
): Promise<{ phone: string | null; phoneVerifiedAt: Date | null }> {
  const pending = await db.phoneVerification.findFirst({
    where: { userId },
    orderBy: { createdAt: "desc" },
  });
  if (!pending) throw new Error("no pending phone verification");

  if (pending.expiresAt < new Date()) throw new Error("verification code expired");

  const attempts = pending.attempts + 1;
  if (attempts > MAX_ATTEMPTS) {
    await db.phoneVerification.update({ where: { id: pending.id }, data: { attempts } });
    throw new Error("too many attempts");
  }

  if (pending.code !== code) {
    await db.phoneVerification.update({ where: { id: pending.id }, data: { attempts } });
    throw new Error("invalid verification code");
  }

  try {
    const [user] = await db.$transaction([
      db.user.update({
        where: { id: userId },
        data: { phone: pending.phone, phoneVerifiedAt: new Date() },
      }),
      db.phoneVerification.delete({ where: { id: pending.id } }),
      db.auditLog.create({
        data: {
          actorId: userId,
          action: "user.phone_verified",
          targetType: "User",
          targetId: userId,
          detail: { phone: pending.phone },
        },
      }),
    ]);
    return { phone: user.phone, phoneVerifiedAt: user.phoneVerifiedAt };
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      throw new Error("phone number already registered to another account");
    }
    throw e;
  }
}
