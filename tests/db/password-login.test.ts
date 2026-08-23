import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import { authorizePassword } from "@/lib/auth/password-login";
import { hashPassword } from "@/lib/auth/passwords";
import { closeRateLimiter } from "@/lib/rate-limit";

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

  it("locks out after 10 FAILED attempts within the window — the 11th attempt is blocked even with the right password", async () => {
    const pw = "correct-horse-battery-staple";
    const hash = await hashPassword(pw);
    const user = await mkUser("lockout1", { passwordHash: hash });

    for (let i = 0; i < 10; i++) {
      const result = await authorizePassword(user.email, "totally-wrong-password-1");
      expect(result).toBeNull();
    }

    const result = await authorizePassword(user.email, pw);
    expect(result).toBeNull();
  });

  it("does NOT lock out on successful logins — 12 correct-password logins in the window all succeed", async () => {
    // This is the fix's teeth: authorizePassword used to call checkRateLimit
    // unconditionally (incrementing on every call, success or failure), so a legitimate
    // user logging in more than the 10/900s limit would lock themselves out even with the
    // right password every time. It must fail against that old behavior and pass now that
    // only failed attempts increment the counter.
    const pw = "correct-horse-battery-staple";
    const hash = await hashPassword(pw);
    const user = await mkUser("repeatok1", { passwordHash: hash });

    for (let i = 0; i < 12; i++) {
      const result = await authorizePassword(user.email, pw);
      expect(result).toEqual({ id: user.id, email: user.email });
    }
  });

  it("fails OPEN (does not block a correct login) when Redis is unreachable", async () => {
    const pw = "correct-horse-battery-staple";
    const hash = await hashPassword(pw);
    const user = await mkUser("redisdown1", { passwordHash: hash });

    // Drop the shared rate-limit client and point REDIS_URL at a port that refuses
    // connections immediately (same technique as tests/db/rate-limit.test.ts's fail-open
    // test) so the next isRateLimited/checkRateLimit call inside authorizePassword builds a
    // fresh client against a genuinely dead Redis, rather than reusing the already-connected
    // healthy one.
    await closeRateLimiter();
    const originalUrl = process.env.REDIS_URL;
    process.env.REDIS_URL = "redis://127.0.0.1:1";
    try {
      const result = await authorizePassword(user.email, pw);
      expect(result).toEqual({ id: user.id, email: user.email });
    } finally {
      process.env.REDIS_URL = originalUrl;
      await closeRateLimiter(); // drop the broken client so later tests reconnect to the real one
    }
  });
});
