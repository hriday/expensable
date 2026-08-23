import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import { issueSetPasswordToken, consumeSetPasswordToken } from "@/lib/auth/password-token";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string) {
  return db.user.create({
    data: { email: `${tag}-${Date.now()}-${Math.random()}@pt.test`, displayName: tag },
  });
}

describe("issueSetPasswordToken / consumeSetPasswordToken", () => {
  it("issues a token whose hash (not the raw token) is stored", async () => {
    const user = await mkUser("issue1");
    const raw = await issueSetPasswordToken(user.id, 30);
    expect(typeof raw).toBe("string");
    expect(raw.length).toBeGreaterThan(20);

    const row = await db.passwordSetToken.findFirst({ where: { userId: user.id } });
    expect(row).not.toBeNull();
    expect(row!.tokenHash).not.toBe(raw);
    expect(row!.usedAt).toBeNull();
    const minutesAhead = (row!.expiresAt.getTime() - Date.now()) / 60_000;
    expect(minutesAhead).toBeGreaterThan(29);
    expect(minutesAhead).toBeLessThanOrEqual(30);
  });

  it("consume returns the userId for a fresh, unused token", async () => {
    const user = await mkUser("consume1");
    const raw = await issueSetPasswordToken(user.id, 30);

    const result = await consumeSetPasswordToken(raw);
    expect(result).toEqual({ userId: user.id });
  });

  it("marks the token used on consume — a second consume of the same token returns null", async () => {
    const user = await mkUser("consume2");
    const raw = await issueSetPasswordToken(user.id, 30);

    const first = await consumeSetPasswordToken(raw);
    expect(first).toEqual({ userId: user.id });

    const second = await consumeSetPasswordToken(raw);
    expect(second).toBeNull();
  });

  it("rejects an expired token", async () => {
    const user = await mkUser("expired1");
    const raw = await issueSetPasswordToken(user.id, 30);
    // Backdate expiresAt into the past, same technique as the other db tests' backdate
    // helpers (e.g. tests/db/phone-verification.test.ts) — avoids waiting on a real clock.
    const row = await db.passwordSetToken.findFirstOrThrow({ where: { userId: user.id } });
    await db.passwordSetToken.update({ where: { id: row.id }, data: { expiresAt: new Date(Date.now() - 1000) } });

    const result = await consumeSetPasswordToken(raw);
    expect(result).toBeNull();
  });

  it("rejects a garbage/unknown token without throwing", async () => {
    await expect(consumeSetPasswordToken("not-a-real-token")).resolves.toBeNull();
  });

  it("never double-consumes under a concurrent race on the same token", async () => {
    const user = await mkUser("race1");
    const raw = await issueSetPasswordToken(user.id, 30);

    const [a, b] = await Promise.all([consumeSetPasswordToken(raw), consumeSetPasswordToken(raw)]);
    const results = [a, b];
    const successes = results.filter((r) => r !== null);
    expect(successes).toHaveLength(1);
    expect(successes[0]).toEqual({ userId: user.id });
  });
});
