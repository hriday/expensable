import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import { authorizePassword } from "@/lib/auth/password-login";
import { hashPassword } from "@/lib/auth/passwords";
import { checkRateLimit, closeRateLimiter } from "@/lib/rate-limit";

const db = new PrismaClient();
afterAll(async () => {
  await db.$disconnect();
  await closeRateLimiter();
});

async function mkUser(tag: string, opts: { passwordHash?: string } = {}) {
  return db.user.create({
    data: {
      email: `${tag}-${Date.now()}-${Math.random()}@pl.test`,
      displayName: tag,
      passwordHash: opts.passwordHash,
    },
  });
}

describe("authorizePassword", () => {
  it("returns {id,email} for the correct password and creates a password AuthIdentity", async () => {
    const pw = "correct-horse-battery-staple";
    const hash = await hashPassword(pw);
    const user = await mkUser("ok1", { passwordHash: hash });

    const result = await authorizePassword(user.email, pw);
    expect(result).toEqual({ id: user.id, email: user.email });

    const identity = await db.authIdentity.findUnique({
      where: { provider_subject: { provider: "password", subject: user.id } },
    });
    expect(identity).not.toBeNull();
    expect(identity!.userId).toBe(user.id);
  });

  it("returns null for a wrong password", async () => {
    const hash = await hashPassword("correct-horse-battery-staple");
    const user = await mkUser("wrong1", { passwordHash: hash });

    const result = await authorizePassword(user.email, "totally-wrong-password-1");
    expect(result).toBeNull();
  });

  it("returns null for a user with no passwordHash", async () => {
    const user = await mkUser("nohash1");
    const result = await authorizePassword(user.email, "whatever-password-123");
    expect(result).toBeNull();
  });

  it("returns null for an unknown email", async () => {
    const result = await authorizePassword(`nobody-${Date.now()}-${Math.random()}@pl.test`, "whatever-password-123");
    expect(result).toBeNull();
  });

  it("locks out after N failures within the window, even with the right password", async () => {
    const pw = "correct-horse-battery-staple";
    const hash = await hashPassword(pw);
    const user = await mkUser("lockout1", { passwordHash: hash });

    // Drive the rate-limit bucket straight to its limit (10 in 900s) — same technique
    // tests/db/receipts-api.test.ts uses to prime its hourly bucket — rather than making 10
    // real failed authorizePassword calls.
    for (let i = 0; i < 10; i++) {
      await checkRateLimit(`pwlogin:${user.email.toLowerCase()}`, 10, 900);
    }

    const result = await authorizePassword(user.email, pw);
    expect(result).toBeNull();
  });
});
