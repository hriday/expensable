import crypto from "node:crypto";
import { db } from "@/lib/db";

// Pluggable auth (Spec B Task 6): the single-use, hashed-at-rest, time-limited token behind
// both the invite ("set your password") and forgot-password flows. Only the token's sha256
// hash is ever persisted (PasswordSetToken.tokenHash) — the raw token is handed back to the
// caller to put in the emailed link and is never stored, so a DB read/leak alone can't be
// used to set an account's password.

export async function issueSetPasswordToken(userId: string, ttlMinutes: number): Promise<string> {
  const raw = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto.createHash("sha256").update(raw).digest("hex");
  await db.passwordSetToken.create({
    data: { userId, tokenHash, expiresAt: new Date(Date.now() + ttlMinutes * 60_000) },
  });
  return raw;
}

// The "found, unused, unexpired" check and the usedAt write happen as a single conditional
// UPDATE (WHERE tokenHash AND usedAt IS NULL AND expiresAt > now), inside a transaction.
// That single-statement WHERE is what makes it race-safe: Postgres serializes concurrent
// UPDATEs against the same row, and a loser only gets to run once the winner's UPDATE has
// committed — at which point usedAt is no longer null, so its own WHERE clause matches zero
// rows. A naive read-then-write (SELECT to check, then UPDATE) would NOT be safe here, since
// both concurrent transactions could read usedAt=null before either writes.
export async function consumeSetPasswordToken(rawToken: string): Promise<{ userId: string } | null> {
  const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
  return db.$transaction(async (tx) => {
    const { count } = await tx.passwordSetToken.updateMany({
      where: { tokenHash, usedAt: null, expiresAt: { gt: new Date() } },
      data: { usedAt: new Date() },
    });
    if (count === 0) return null;
    const row = await tx.passwordSetToken.findUnique({ where: { tokenHash } });
    if (!row) return null;
    return { userId: row.userId };
  });
}
