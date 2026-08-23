import crypto from "node:crypto";
import { Prisma, User, UserEmail } from "@prisma/client";
import { db } from "@/lib/db";
import { sendEmail } from "@/lib/email/smtp2go";
import { alternateEmailVerificationEmail } from "@/lib/email/templates";
import { checkRateLimit } from "@/lib/rate-limit";

type Client = Prisma.TransactionClient | typeof db;

// Plan 21 — same numbers as src/lib/phone.ts so the two verification flows feel identical.
const CODE_EXPIRY_MINUTES = 10;
const MAX_ATTEMPTS = 5;
export const MAX_ALTERNATE_EMAILS = 10;
export const RESEND_COOLDOWN_SECONDS = 60;
// M2: the 60s cooldown and MAX_ALTERNATE_EMAILS cap are both keyed to *current* rows, so a
// delete→re-add cycle resets both — an authenticated open relay for unlimited branded
// verification emails to arbitrary addresses. This is a per-USER rolling send cap,
// independent of row state (Redis-backed, since there's no natural per-day row to count),
// checked right before every deliverCode() call from either addAlternateEmail (new-row and
// resend-as-add paths) or resendAlternateEmailCode.
export const ALT_EMAIL_DAILY_SEND_LIMIT = 20;

export type AlternateEmailView = { id: string; email: string; verifiedAt: Date | null; createdAt: Date };

// L3 (Plan 23 batch 5): a single, maximally generic message for every "this address belongs
// to SOMEONE ELSE" case — whether that's another user's primary email or another user's
// alternate (verified or pending-unexpired). Previously the two cross-user paths already
// happened to share one string ("email already registered to another account"), but that
// string itself still told a prober "this address exists in the system as a REGISTERED
// account" (as opposed to, say, a malformed-but-available address) — collapsing to a fully
// non-committal message removes even that. Kept ONLY for cross-user cases: the caller's own
// rows (own-primary, own-already-verified-alt) keep their specific, informative messages
// below — those aren't enumeration (you already know your own email).
const CANNOT_ADD = "that address can't be added";

function toView(row: UserEmail): AlternateEmailView {
  return { id: row.id, email: row.email, verifiedAt: row.verifiedAt, createdAt: row.createdAt };
}

function generateCode(): string {
  return crypto.randomInt(0, 1000000).toString().padStart(6, "0");
}

function expiry(): Date {
  return new Date(Date.now() + CODE_EXPIRY_MINUTES * 60_000);
}

/** True while the row's current code is younger than RESEND_COOLDOWN_SECONDS (derived from codeExpiresAt — no extra column). */
function withinResendCooldown(row: { codeExpiresAt: Date }, now = new Date()): boolean {
  const issuedAt = row.codeExpiresAt.getTime() - CODE_EXPIRY_MINUTES * 60_000;
  return now.getTime() - issuedAt < RESEND_COOLDOWN_SECONDS * 1000;
}

/**
 * Trims + lowercases and applies a pragmatic shape check (one `@`, non-empty local part,
 * a dotted domain whose labels are non-empty, no whitespace, ≤254 chars). Deliberately not
 * a full RFC 5322 grammar — the address only ever has to round-trip through mailparser /
 * Graph as a header From, and those never produce the exotic forms a strict grammar admits.
 */
export function normalizeEmail(raw: string): string {
  if (typeof raw !== "string") throw new Error("invalid email address");
  const email = raw.trim().toLowerCase();
  if (email.length === 0 || email.length > 254 || /\s/.test(email)) throw new Error("invalid email address");
  const at = email.indexOf("@");
  if (at <= 0 || at === email.length - 1 || at !== email.lastIndexOf("@")) throw new Error("invalid email address");
  const domain = email.slice(at + 1);
  const labels = domain.split(".");
  if (labels.length < 2 || labels.some((l) => l.length === 0)) throw new Error("invalid email address");
  return email;
}

/**
 * Sends the current code for `row` to the alternate address itself. The row is already
 * committed by every caller, so a delivery failure surfaces as /could not send/ and the
 * user can Resend instead of re-adding. Mirrors the phone flow's keyless-dev behaviour:
 * when SMTP2GO is unconfigured the code is logged server-side and never returned to a client.
 */
async function deliverCode(userId: string, row: UserEmail): Promise<void> {
  // M2: checked here — the single choke point both addAlternateEmail and
  // resendAlternateEmailCode funnel through — so it's enforced regardless of whether the
  // row backing this send is brand new, a re-add-as-resend, or a straight resend.
  const daily = await checkRateLimit(`alt-email:daily:${userId}`, ALT_EMAIL_DAILY_SEND_LIMIT, 24 * 60 * 60);
  if (!daily.allowed) {
    throw new Error(`daily limit of ${ALT_EMAIL_DAILY_SEND_LIMIT} verification emails reached — try again tomorrow`);
  }

  const user = await db.user.findUniqueOrThrow({ where: { id: userId } });
  const content = await alternateEmailVerificationEmail(user.displayName, row.code);
  try {
    const result = await sendEmail({ to: [row.email], subject: content.subject, html: content.html, text: content.text });
    // M7: sendEmail() itself now throws in production instead of returning { skipped: true }
    // (see src/lib/email/smtp2go.ts), so this is unreachable in prod — the NODE_ENV check
    // here is defense in depth against ever printing a live code/address to the container log.
    if (result.skipped && process.env.NODE_ENV !== "production") {
      console.log("[email skipped] alternate-email verification code for", row.email, "is", row.code);
    }
  } catch (err) {
    console.error("[user-emails] verification send failed:", err instanceof Error ? err.message : err);
    throw new Error("could not send verification email — the address was saved; use Resend to try again in a minute");
  }
}

export async function listAlternateEmails(userId: string): Promise<AlternateEmailView[]> {
  const rows = await db.userEmail.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });
  return rows.map(toView);
}

/**
 * Registers a new alternate address for `userId` and emails it a verification code.
 * Duplicate rules (spec order): any user's primary → reject; another user's verified or
 * unexpired-pending row → reject; another user's EXPIRED pending row → deleted and the
 * address claimed; caller's own verified row → reject; caller's own pending row → resend
 * (subject to the same RESEND_COOLDOWN_SECONDS throttle as resendAlternateEmailCode, and
 * audited the same way as a resend).
 * Cap of MAX_ALTERNATE_EMAILS counts verified + pending. The DB unique on `email` is the
 * race backstop (P2002 → "already registered").
 */
export async function addAlternateEmail(userId: string, raw: string): Promise<AlternateEmailView> {
  const email = normalizeEmail(raw);

  const primaryOwner = await db.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } } });
  if (primaryOwner) {
    throw new Error(primaryOwner.id === userId ? "that is already your primary address" : CANNOT_ADD);
  }

  const existing = await db.userEmail.findUnique({ where: { email } });
  const now = new Date();

  let row: UserEmail;
  if (existing && existing.userId === userId) {
    if (existing.verifiedAt) throw new Error("email already added to your account");
    if (withinResendCooldown(existing)) throw new Error("please wait a minute before requesting another code");
    const [updated] = await db.$transaction([
      db.userEmail.update({
        where: { id: existing.id },
        data: { code: generateCode(), codeExpiresAt: expiry(), attempts: 0 },
      }),
      db.auditLog.create({
        data: { actorId: userId, action: "user.alt_email_code_resent", targetType: "User", targetId: userId, detail: { email } },
      }),
    ]);
    row = updated;
  } else {
    if (existing && (existing.verifiedAt || existing.codeExpiresAt > now)) throw new Error(CANNOT_ADD);

    const count = await db.userEmail.count({ where: { userId } });
    if (count >= MAX_ALTERNATE_EMAILS) {
      throw new Error(`limit of ${MAX_ALTERNATE_EMAILS} additional email addresses reached`);
    }

    try {
      row = await db.$transaction(async (tx) => {
        // another user's expired claim — conditional delete so a concurrent resend/confirm by that
        // other user can never lose a verified row, and a concurrent delete can't surface an unhandled P2025
        if (existing) {
          await tx.userEmail.deleteMany({ where: { id: existing.id, verifiedAt: null, codeExpiresAt: { lt: now } } });
        }
        const created = await tx.userEmail.create({
          data: { userId, email, code: generateCode(), codeExpiresAt: expiry() },
        });
        await tx.auditLog.create({
          data: { actorId: userId, action: "user.alt_email_added", targetType: "User", targetId: userId, detail: { email } },
        });
        return created;
      });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") throw new Error(CANNOT_ADD);
      throw e;
    }
  }

  await deliverCode(userId, row);
  return toView(row);
}

async function ownedRow(userId: string, id: string): Promise<UserEmail> {
  const row = await db.userEmail.findFirst({ where: { id, userId } });
  if (!row) throw new Error("email not found");
  return row;
}

/**
 * Confirms a pending alternate address. Attempt accounting mirrors phone.ts: each call
 * increments `attempts`; once past MAX_ATTEMPTS the row refuses even the right code until
 * Resend resets it. Success stamps verifiedAt (the code stays in the row but is inert).
 */
export async function confirmAlternateEmail(userId: string, id: string, code: string): Promise<AlternateEmailView> {
  const row = await ownedRow(userId, id);
  if (row.verifiedAt) throw new Error("email already verified");
  if (row.codeExpiresAt < new Date()) throw new Error("verification code expired");

  const attempts = row.attempts + 1;
  if (attempts > MAX_ATTEMPTS) {
    await db.userEmail.update({ where: { id: row.id }, data: { attempts } });
    throw new Error("too many attempts — request a new code with Resend (available a minute after the last one)");
  }
  if (row.code !== code.trim()) {
    await db.userEmail.update({ where: { id: row.id }, data: { attempts } });
    throw new Error("invalid verification code");
  }

  const [updated] = await db.$transaction([
    db.userEmail.update({ where: { id: row.id }, data: { verifiedAt: new Date(), attempts } }),
    db.auditLog.create({
      data: { actorId: userId, action: "user.alt_email_verified", targetType: "User", targetId: userId, detail: { email: row.email } },
    }),
  ]);
  return toView(updated);
}

/**
 * Regenerates and re-sends the code for one of `userId`'s pending alternate addresses.
 * Ownership is checked first (unowned/missing rows → "not found"), then verified status
 * (an already-verified row can never be resent), then the RESEND_COOLDOWN_SECONDS throttle
 * (derived from the existing row's codeExpiresAt — no extra column) so a resend can't be
 * used to spam the address. Every successful resend is audited.
 */
export async function resendAlternateEmailCode(userId: string, id: string): Promise<void> {
  const row = await ownedRow(userId, id);
  if (row.verifiedAt) throw new Error("email already verified");
  if (withinResendCooldown(row)) throw new Error("please wait a minute before requesting another code");
  const [updated] = await db.$transaction([
    db.userEmail.update({
      where: { id: row.id },
      data: { code: generateCode(), codeExpiresAt: expiry(), attempts: 0 },
    }),
    db.auditLog.create({
      data: { actorId: userId, action: "user.alt_email_code_resent", targetType: "User", targetId: userId, detail: { email: row.email } },
    }),
  ]);
  await deliverCode(userId, updated);
}

/**
 * Deletes one of `userId`'s alternate addresses. `actorId` is the session user — the owner
 * on the profile page, the admin on the admin page — so admin removals audit with the
 * admin as actor and the owner as target.
 */
export async function removeAlternateEmail(userId: string, id: string, actorId: string): Promise<void> {
  const row = await ownedRow(userId, id);
  await db.$transaction([
    db.userEmail.delete({ where: { id: row.id } }),
    db.auditLog.create({
      data: {
        actorId,
        action: "user.alt_email_removed",
        targetType: "User",
        targetId: userId,
        detail: { email: row.email, verified: row.verifiedAt !== null, byAdmin: actorId !== userId },
      },
    }),
  ]);
}

/**
 * Plan 21: the ONE sender-match used by both inbound paths (SMTP listener and O365 poller).
 * Primary `User.email` first (case-insensitive, unchanged behaviour), then a VERIFIED
 * alternate. Never throws on a malformed address — inbound mail is untrusted input and the
 * callers treat null as "unknown sender". Callers keep auditing the ORIGINAL sender
 * address they saw, so a personal-address match still leaves provenance in the trail.
 */
export async function findUserByInboundAddress(address: string, client: Client = db): Promise<User | null> {
  const email = (address ?? "").trim().toLowerCase();
  if (!email) return null;
  const primary = await client.user.findFirst({ where: { email: { equals: email, mode: "insensitive" } } });
  if (primary) return primary;
  const alt = await client.userEmail.findFirst({ where: { email, verifiedAt: { not: null } }, include: { user: true } });
  return alt?.user ?? null;
}
