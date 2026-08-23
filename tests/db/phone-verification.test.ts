import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient } from "@prisma/client";
import { startPhoneVerification, confirmPhoneVerification, PHONE_DAILY_LIMIT } from "@/lib/phone";
import { closeRateLimiter } from "@/lib/rate-limit";

const db = new PrismaClient();
afterAll(async () => {
  await db.$disconnect();
  await closeRateLimiter();
});

async function mkUser(tag: string) {
  return db.user.create({
    data: { entraOid: `pv-${tag}-${Math.random()}`, email: `${tag}-${Date.now()}-${Math.random()}@pv.test`, displayName: tag },
  });
}

/** Backdates the user's current pending row's createdAt so it reads as issued 61s ago —
 * just outside PHONE_RESEND_COOLDOWN_SECONDS — letting a test issue a second send without
 * waiting on a real clock. */
async function backdatePending(userId: string) {
  const row = await db.phoneVerification.findFirstOrThrow({ where: { userId }, orderBy: { createdAt: "desc" } });
  await db.phoneVerification.update({ where: { id: row.id }, data: { createdAt: new Date(Date.now() - 61_000) } });
}

describe("startPhoneVerification", () => {
  it("creates a pending row with a 6-digit code and ~10min expiry", async () => {
    const user = await mkUser("start1");
    await startPhoneVerification(user.id, "416-555-1234");

    const row = await db.phoneVerification.findFirst({ where: { userId: user.id } });
    expect(row).not.toBeNull();
    expect(row!.phone).toBe("+14165551234");
    expect(row!.code).toMatch(/^\d{6}$/);
    expect(row!.attempts).toBe(0);
    const minutesAhead = (row!.expiresAt.getTime() - Date.now()) / 60_000;
    expect(minutesAhead).toBeGreaterThan(9);
    expect(minutesAhead).toBeLessThanOrEqual(10);
  });

  it("replaces a prior pending row for the same user", async () => {
    const user = await mkUser("start2");
    await startPhoneVerification(user.id, "4165551111");
    const first = await db.phoneVerification.findFirst({ where: { userId: user.id } });
    await backdatePending(user.id); // outside the M1 cooldown, otherwise this second call is rejected

    await startPhoneVerification(user.id, "4165552222");

    const rows = await db.phoneVerification.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0].phone).toBe("+14165552222");
    expect(rows[0].id).not.toBe(first!.id);
  });

  it("rejects a number already confirmed to another user", async () => {
    const owner = await mkUser("owner1");
    await db.user.update({ where: { id: owner.id }, data: { phone: "+14165553333", phoneVerifiedAt: new Date() } });

    const claimant = await mkUser("claimant1");
    await expect(startPhoneVerification(claimant.id, "4165553333")).rejects.toThrow(/already registered/);
  });

  it("allows the same user to re-verify their own already-claimed number", async () => {
    const user = await mkUser("start3");
    await db.user.update({ where: { id: user.id }, data: { phone: "+14165554444", phoneVerifiedAt: new Date() } });

    await expect(startPhoneVerification(user.id, "4165554444")).resolves.toBeUndefined();
  });

  // M1: SMS pumping — a fresh SMS with no throttle at all previously.
  it("rejects a second send in quick succession with a cooldown error (M1)", async () => {
    const user = await mkUser("cooldown1");
    await startPhoneVerification(user.id, "4165558888");
    await expect(startPhoneVerification(user.id, "4165558888")).rejects.toThrow(/please wait/);
    // still only one pending row — the rejected call never replaced it
    const rows = await db.phoneVerification.findMany({ where: { userId: user.id } });
    expect(rows).toHaveLength(1);
  });

  it(`rejects the ${PHONE_DAILY_LIMIT + 1}th send in a day with a daily-limit error (M1)`, async () => {
    const user = await mkUser("dailycap1");
    for (let i = 0; i < PHONE_DAILY_LIMIT; i++) {
      await startPhoneVerification(user.id, "4165559999");
      await backdatePending(user.id); // clear the cooldown so the next send isn't blocked by it instead
    }
    await expect(startPhoneVerification(user.id, "4165559999")).rejects.toThrow(/daily limit/);
  });

  it("rejects an invalid phone number", async () => {
    const user = await mkUser("start4");
    await expect(startPhoneVerification(user.id, "not-a-phone")).rejects.toThrow(/invalid phone/);
  });
});

describe("confirmPhoneVerification", () => {
  it("on correct code, sets User.phone + phoneVerifiedAt, deletes the row, and audits", async () => {
    const user = await mkUser("confirm1");
    await startPhoneVerification(user.id, "4165555555");
    const pending = await db.phoneVerification.findFirstOrThrow({ where: { userId: user.id } });

    const result = await confirmPhoneVerification(user.id, pending.code);

    expect(result.phone).toBe("+14165555555");
    expect(result.phoneVerifiedAt).not.toBeNull();

    const updated = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(updated.phone).toBe("+14165555555");
    expect(updated.phoneVerifiedAt).not.toBeNull();

    const rowGone = await db.phoneVerification.findFirst({ where: { userId: user.id } });
    expect(rowGone).toBeNull();

    const audit = await db.auditLog.findFirst({ where: { targetId: user.id, action: "user.phone_verified" } });
    expect(audit).not.toBeNull();
    expect(audit!.actorId).toBe(user.id);
    expect((audit!.detail as { phone: string }).phone).toBe("+14165555555");
  });

  it("increments attempts on a wrong code and rejects with too many attempts on the 6th try", async () => {
    const user = await mkUser("confirm2");
    await startPhoneVerification(user.id, "4165556666");

    for (let i = 1; i <= 5; i++) {
      await expect(confirmPhoneVerification(user.id, "000000")).rejects.toThrow(/invalid verification code/);
      const row = await db.phoneVerification.findFirstOrThrow({ where: { userId: user.id } });
      expect(row.attempts).toBe(i);
    }

    await expect(confirmPhoneVerification(user.id, "000000")).rejects.toThrow(/too many attempts/);

    // the user's phone was never set
    const updated = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(updated.phone).toBeNull();
  });

  it("rejects an expired code", async () => {
    const user = await mkUser("confirm3");
    await db.phoneVerification.create({
      data: { userId: user.id, phone: "+14165557777", code: "123456", expiresAt: new Date(Date.now() - 1000) },
    });

    await expect(confirmPhoneVerification(user.id, "123456")).rejects.toThrow(/expired/);
  });

  it("rejects when there is no pending verification", async () => {
    const user = await mkUser("confirm4");
    await expect(confirmPhoneVerification(user.id, "123456")).rejects.toThrow(/no pending/);
  });
});
