import { describe, it, expect, vi, afterAll, beforeEach } from "vitest";
import { PrismaClient } from "@prisma/client";

vi.mock("@/lib/email/smtp2go", () => ({
  sendEmail: vi.fn().mockResolvedValue({ skipped: true }),
}));

import { sendEmail } from "@/lib/email/smtp2go";
import {
  addAlternateEmail,
  listAlternateEmails,
  normalizeEmail,
  confirmAlternateEmail,
  resendAlternateEmailCode,
  removeAlternateEmail,
  findUserByInboundAddress,
  MAX_ALTERNATE_EMAILS,
  ALT_EMAIL_DAILY_SEND_LIMIT,
} from "@/lib/user-emails";
import { closeRateLimiter } from "@/lib/rate-limit";

const db = new PrismaClient();
const mockedSend = vi.mocked(sendEmail);
afterAll(async () => {
  await db.$disconnect();
  await closeRateLimiter();
});
beforeEach(() => mockedSend.mockClear());

async function mkUser(tag: string) {
  return db.user.create({
    data: {
      entraOid: `ue-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@ue.test`,
      displayName: tag,
    },
  });
}
function uniq(tag: string) {
  return `${tag}-${Date.now()}-${Math.floor(Math.random() * 1e6)}@personal.test`;
}
/** Backdates a row's code so it reads as issued 61s ago — just outside RESEND_COOLDOWN_SECONDS. */
function backdateCode(id: string) {
  return db.userEmail.update({ where: { id }, data: { code: "000000", codeExpiresAt: new Date(Date.now() + (10 * 60 - 61) * 1000) } });
}

describe("normalizeEmail", () => {
  it("trims and lowercases", () => {
    expect(normalizeEmail("  Kelly.T@Gmail.COM ")).toBe("kelly.t@gmail.com");
  });
  it.each(["", "nope", "a@b", "a b@c.com", "@x.com", "a@", "a@b.", "a@b@c.com"])("rejects %j", (bad) => {
    expect(() => normalizeEmail(bad)).toThrow(/invalid email/);
  });
});

describe("addAlternateEmail", () => {
  it("creates a pending row with a 6-digit code, ~10min expiry, sends the code to the NEW address, audits", async () => {
    const user = await mkUser("add1");
    const addr = uniq("kelly");
    const view = await addAlternateEmail(user.id, ` ${addr.toUpperCase()} `);

    expect(view.email).toBe(addr);
    expect(view.verifiedAt).toBeNull();

    const row = await db.userEmail.findUniqueOrThrow({ where: { email: addr } });
    expect(row.userId).toBe(user.id);
    expect(row.code).toMatch(/^\d{6}$/);
    expect(row.attempts).toBe(0);
    const minutesAhead = (row.codeExpiresAt.getTime() - Date.now()) / 60_000;
    expect(minutesAhead).toBeGreaterThan(9);
    expect(minutesAhead).toBeLessThanOrEqual(10);

    expect(mockedSend).toHaveBeenCalledTimes(1);
    expect(mockedSend.mock.calls[0][0].to).toEqual([addr]);
    expect(mockedSend.mock.calls[0][0].html).toContain(row.code);

    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "user.alt_email_added" } });
    expect(audit?.detail).toMatchObject({ email: addr });
  });

  it("rejects an invalid address", async () => {
    const user = await mkUser("add2");
    await expect(addAlternateEmail(user.id, "not-an-email")).rejects.toThrow(/invalid email/);
  });

  it("rejects the caller's own primary address", async () => {
    const user = await mkUser("add3");
    await expect(addAlternateEmail(user.id, user.email.toUpperCase())).rejects.toThrow(/already your primary/);
  });

  // L3 (Plan 23 batch 5): every cross-user case (belongs to another user's primary, or to
  // another user's verified/pending alternate) now throws the SAME generic message — the
  // point of the fix is that these three tests are no longer distinguishable from each other
  // by message text (only from the caller's-own-row cases above, which keep their specific
  // messages).
  it("rejects another user's primary address", async () => {
    const other = await mkUser("add4-other");
    const user = await mkUser("add4");
    await expect(addAlternateEmail(user.id, other.email)).rejects.toThrow(/can't be added/);
  });

  it("rejects an address another user has verified", async () => {
    const owner = await mkUser("add5-owner");
    const addr = uniq("taken");
    await db.userEmail.create({ data: { userId: owner.id, email: addr, verifiedAt: new Date(), code: "000000", codeExpiresAt: new Date() } });
    const user = await mkUser("add5");
    await expect(addAlternateEmail(user.id, addr)).rejects.toThrow(/can't be added/);
  });

  it("rejects an address another user has pending and unexpired", async () => {
    const owner = await mkUser("add6-owner");
    const addr = uniq("pending");
    await db.userEmail.create({ data: { userId: owner.id, email: addr, code: "000000", codeExpiresAt: new Date(Date.now() + 5 * 60_000) } });
    const user = await mkUser("add6");
    await expect(addAlternateEmail(user.id, addr)).rejects.toThrow(/can't be added/);
  });

  it("reclaims an address another user left pending and EXPIRED (their row is deleted)", async () => {
    const owner = await mkUser("add7-owner");
    const addr = uniq("stale");
    const stale = await db.userEmail.create({ data: { userId: owner.id, email: addr, code: "000000", codeExpiresAt: new Date(Date.now() - 60_000) } });
    const user = await mkUser("add7");
    const view = await addAlternateEmail(user.id, addr);
    expect(view.email).toBe(addr);
    const rows = await db.userEmail.findMany({ where: { email: addr } });
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe(user.id);
    expect(rows[0].id).not.toBe(stale.id);
  });

  it("rejects re-adding an address the caller already verified", async () => {
    const user = await mkUser("add8");
    const addr = uniq("mine");
    await db.userEmail.create({ data: { userId: user.id, email: addr, verifiedAt: new Date(), code: "000000", codeExpiresAt: new Date() } });
    await expect(addAlternateEmail(user.id, addr)).rejects.toThrow(/already added/);
  });

  it("re-adding the caller's own PENDING address acts as a resend: same row, new code, attempts reset, one more send", async () => {
    const user = await mkUser("add9");
    const addr = uniq("again");
    const first = await addAlternateEmail(user.id, addr);
    // Outside RESEND_COOLDOWN_SECONDS, otherwise the resend-acting re-add is throttled.
    await backdateCode(first.id);
    await db.userEmail.update({ where: { id: first.id }, data: { attempts: 3 } });
    const before = await db.userEmail.findUniqueOrThrow({ where: { id: first.id } });

    const second = await addAlternateEmail(user.id, addr);
    expect(second.id).toBe(first.id);
    const after = await db.userEmail.findUniqueOrThrow({ where: { id: first.id } });
    expect(after.attempts).toBe(0);
    expect(after.code).not.toBe("000000");
    expect(after.codeExpiresAt.getTime()).toBeGreaterThanOrEqual(before.codeExpiresAt.getTime());
    expect(mockedSend).toHaveBeenCalledTimes(2);
    expect((await db.userEmail.findMany({ where: { userId: user.id } })).length).toBe(1);
  });

  it(`refuses the ${MAX_ALTERNATE_EMAILS + 1}th address (verified + pending both count)`, async () => {
    const user = await mkUser("add10");
    for (let i = 0; i < MAX_ALTERNATE_EMAILS; i++) {
      await db.userEmail.create({
        data: { userId: user.id, email: uniq(`cap${i}`), verifiedAt: i % 2 ? new Date() : null, code: "000000", codeExpiresAt: new Date(Date.now() + 60_000) },
      });
    }
    await expect(addAlternateEmail(user.id, uniq("overflow"))).rejects.toThrow(/limit/);
  });

  it("re-adding the caller's own PENDING address immediately after add: throttled with /please wait/", async () => {
    const user = await mkUser("add12");
    const addr = uniq("throttled");
    await addAlternateEmail(user.id, addr);
    await expect(addAlternateEmail(user.id, addr)).rejects.toThrow(/please wait/);
    expect(mockedSend).toHaveBeenCalledTimes(1);
  });

  it("keeps the row and throws /could not send/ when the mailer throws, so the user can Resend", async () => {
    mockedSend.mockRejectedValueOnce(new Error("smtp2go down"));
    const user = await mkUser("add11");
    const addr = uniq("sendfail");
    await expect(addAlternateEmail(user.id, addr)).rejects.toThrow(/could not send/);
    const row = await db.userEmail.findUnique({ where: { email: addr } });
    expect(row?.userId).toBe(user.id);
  });
});

describe("listAlternateEmails", () => {
  it("returns the caller's rows oldest-first with only view fields", async () => {
    const user = await mkUser("list1");
    const a = uniq("a"), b = uniq("b");
    await addAlternateEmail(user.id, a);
    await addAlternateEmail(user.id, b);
    const list = await listAlternateEmails(user.id);
    expect(list.map((e) => e.email)).toEqual([a, b]);
    expect(Object.keys(list[0]).sort()).toEqual(["createdAt", "email", "id", "verifiedAt"]);
  });
});

describe("confirmAlternateEmail", () => {
  it("correct code → verifiedAt set, view returned, audits user.alt_email_verified", async () => {
    const user = await mkUser("c1");
    const view = await addAlternateEmail(user.id, uniq("c1"));
    const row = await db.userEmail.findUniqueOrThrow({ where: { id: view.id } });

    const confirmed = await confirmAlternateEmail(user.id, view.id, row.code);
    expect(confirmed.verifiedAt).not.toBeNull();
    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "user.alt_email_verified" } });
    expect(audit?.detail).toMatchObject({ email: view.email });
  });

  it("wrong code increments attempts; the 6th try is refused with /too many attempts/ even if correct", async () => {
    const user = await mkUser("c2");
    const view = await addAlternateEmail(user.id, uniq("c2"));
    const row = await db.userEmail.findUniqueOrThrow({ where: { id: view.id } });
    const wrong = row.code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) {
      await expect(confirmAlternateEmail(user.id, view.id, wrong)).rejects.toThrow(/invalid verification code/);
    }
    expect((await db.userEmail.findUniqueOrThrow({ where: { id: view.id } })).attempts).toBe(5);
    await expect(confirmAlternateEmail(user.id, view.id, row.code)).rejects.toThrow(/too many attempts/);
    expect((await db.userEmail.findUniqueOrThrow({ where: { id: view.id } })).verifiedAt).toBeNull();
  });

  it("expired code → /expired/", async () => {
    const user = await mkUser("c3");
    const view = await addAlternateEmail(user.id, uniq("c3"));
    const row = await db.userEmail.update({ where: { id: view.id }, data: { codeExpiresAt: new Date(Date.now() - 1000) } });
    await expect(confirmAlternateEmail(user.id, view.id, row.code)).rejects.toThrow(/expired/);
  });

  it("another user's row → /not found/ (ownership is enforced)", async () => {
    const owner = await mkUser("c4-owner");
    const intruder = await mkUser("c4");
    const view = await addAlternateEmail(owner.id, uniq("c4"));
    const row = await db.userEmail.findUniqueOrThrow({ where: { id: view.id } });
    await expect(confirmAlternateEmail(intruder.id, view.id, row.code)).rejects.toThrow(/not found/);
  });

  it("already-verified row → /already verified/", async () => {
    const user = await mkUser("c5");
    const view = await addAlternateEmail(user.id, uniq("c5"));
    const row = await db.userEmail.findUniqueOrThrow({ where: { id: view.id } });
    await confirmAlternateEmail(user.id, view.id, row.code);
    await expect(confirmAlternateEmail(user.id, view.id, row.code)).rejects.toThrow(/already verified/);
  });
});

describe("resendAlternateEmailCode", () => {
  it("regenerates the code, resets attempts and expiry, sends again", async () => {
    const user = await mkUser("r1");
    const view = await addAlternateEmail(user.id, uniq("r1"));
    await db.userEmail.update({ where: { id: view.id }, data: { attempts: 4, codeExpiresAt: new Date(Date.now() - 1000) } });

    await resendAlternateEmailCode(user.id, view.id);

    const row = await db.userEmail.findUniqueOrThrow({ where: { id: view.id } });
    expect(row.attempts).toBe(0);
    expect(row.codeExpiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(mockedSend).toHaveBeenCalledTimes(2);
  });

  it("verified row → /already verified/; another user's row → /not found/", async () => {
    const user = await mkUser("r2");
    const other = await mkUser("r2-other");
    const view = await addAlternateEmail(user.id, uniq("r2"));
    await expect(resendAlternateEmailCode(other.id, view.id)).rejects.toThrow(/not found/);
    const row = await db.userEmail.findUniqueOrThrow({ where: { id: view.id } });
    await confirmAlternateEmail(user.id, view.id, row.code);
    // Resent immediately (well within RESEND_COOLDOWN_SECONDS) - already-verified must still
    // win over the cooldown, proving the verified check runs before the cooldown check.
    await expect(resendAlternateEmailCode(user.id, view.id)).rejects.toThrow(/already verified/);
  });

  it("immediately after add: rejects /please wait/, no second send", async () => {
    const user = await mkUser("r3");
    const view = await addAlternateEmail(user.id, uniq("r3"));
    await expect(resendAlternateEmailCode(user.id, view.id)).rejects.toThrow(/please wait/);
    expect(mockedSend).toHaveBeenCalledTimes(1);
  });

  it("outside the cooldown: succeeds, sends again, audits user.alt_email_code_resent", async () => {
    const user = await mkUser("r4");
    const addr = uniq("r4");
    const view = await addAlternateEmail(user.id, addr);
    await backdateCode(view.id);

    await resendAlternateEmailCode(user.id, view.id);

    expect(mockedSend).toHaveBeenCalledTimes(2);
    const audit = await db.auditLog.findFirst({ where: { actorId: user.id, action: "user.alt_email_code_resent" } });
    expect(audit?.detail).toMatchObject({ email: addr });
  });
});

describe("removeAlternateEmail", () => {
  it("owner removes: row gone, audit actor = owner, detail has email + verified flag", async () => {
    const user = await mkUser("d1");
    const view = await addAlternateEmail(user.id, uniq("d1"));
    await removeAlternateEmail(user.id, view.id, user.id);
    expect(await db.userEmail.findUnique({ where: { id: view.id } })).toBeNull();
    const audit = await db.auditLog.findFirst({ where: { action: "user.alt_email_removed", targetId: user.id } });
    expect(audit?.actorId).toBe(user.id);
    expect(audit?.detail).toMatchObject({ email: view.email, verified: false });
  });

  it("admin removes on the owner's behalf: audit actor = admin, target = owner", async () => {
    const admin = await mkUser("d2-admin");
    const user = await mkUser("d2");
    const view = await addAlternateEmail(user.id, uniq("d2"));
    await removeAlternateEmail(user.id, view.id, admin.id);
    const audit = await db.auditLog.findFirst({ where: { action: "user.alt_email_removed", targetId: user.id, actorId: admin.id } });
    expect(audit).not.toBeNull();
  });

  it("row belonging to someone else → /not found/, nothing deleted", async () => {
    const owner = await mkUser("d3-owner");
    const other = await mkUser("d3");
    const view = await addAlternateEmail(owner.id, uniq("d3"));
    await expect(removeAlternateEmail(other.id, view.id, other.id)).rejects.toThrow(/not found/);
    expect(await db.userEmail.findUnique({ where: { id: view.id } })).not.toBeNull();
  });
});

// M2: the per-address 60s cooldown and the 10-address cap are both keyed to *current* rows,
// so deleting an address and re-adding it hits neither — this per-USER rolling cap (Redis,
// independent of row state) is what actually closes the relay.
describe("M2: per-user rolling send cap blocks the delete→re-add relay", () => {
  it(`blocks the ${ALT_EMAIL_DAILY_SEND_LIMIT + 1}th verification send in a day, even across delete→re-add cycles`, async () => {
    const user = await mkUser("relay1");
    for (let i = 0; i < ALT_EMAIL_DAILY_SEND_LIMIT; i++) {
      const view = await addAlternateEmail(user.id, uniq(`relay${i}`));
      await removeAlternateEmail(user.id, view.id, user.id);
    }
    expect(mockedSend).toHaveBeenCalledTimes(ALT_EMAIL_DAILY_SEND_LIMIT);

    await expect(addAlternateEmail(user.id, uniq("relay-over"))).rejects.toThrow(/daily limit/);
    // the over-cap call never reached deliverCode
    expect(mockedSend).toHaveBeenCalledTimes(ALT_EMAIL_DAILY_SEND_LIMIT);
  });
});

describe("findUserByInboundAddress", () => {
  it("matches the primary email case-insensitively", async () => {
    const user = await mkUser("f1");
    const found = await findUserByInboundAddress(user.email.toUpperCase());
    expect(found?.id).toBe(user.id);
  });

  it("matches a VERIFIED alternate (any casing) and returns its owner", async () => {
    const user = await mkUser("f2");
    const view = await addAlternateEmail(user.id, uniq("f2"));
    const row = await db.userEmail.findUniqueOrThrow({ where: { id: view.id } });
    await confirmAlternateEmail(user.id, view.id, row.code);
    const found = await findUserByInboundAddress(` ${view.email.toUpperCase()} `);
    expect(found?.id).toBe(user.id);
  });

  it("does NOT match a pending alternate", async () => {
    const user = await mkUser("f3");
    const view = await addAlternateEmail(user.id, uniq("f3"));
    expect(await findUserByInboundAddress(view.email)).toBeNull();
  });

  it("returns null for garbage / unknown without throwing", async () => {
    expect(await findUserByInboundAddress("")).toBeNull();
    expect(await findUserByInboundAddress("nobody@nowhere.test")).toBeNull();
    expect(await findUserByInboundAddress("not an email")).toBeNull();
  });
});
