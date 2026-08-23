import { describe, it, expect, vi, afterAll, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient } from "@prisma/client";
import crypto from "node:crypto";

vi.mock("@/lib/email/smtp2go", () => ({ sendEmail: vi.fn().mockResolvedValue({ skipped: true }) }));
// src/lib/api-route.ts (imported by both routes under test) pulls in @/lib/authz, which
// imports the real @/auth (next-auth) — mock it out, same as tests/db/user-emails-routes.test.ts,
// so this file doesn't need a real next-auth session/module setup.
vi.mock("@/auth", () => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));

import { sendEmail } from "@/lib/email/smtp2go";
import { POST as setPasswordRoute } from "@/app/api/auth/set-password/route";
import { POST as forgotPasswordRoute } from "@/app/api/auth/forgot-password/route";
import { hashPassword } from "@/lib/auth/passwords";
import { issueSetPasswordToken } from "@/lib/auth/password-token";
import { closeRateLimiter } from "@/lib/rate-limit";

const mockedSendEmail = vi.mocked(sendEmail);
const db = new PrismaClient();

afterAll(async () => {
  await db.$disconnect();
  await closeRateLimiter();
});

const ORIGINAL_ADMIN_EMAILS = process.env.ADMIN_EMAILS;
beforeEach(() => {
  mockedSendEmail.mockClear();
});
afterEach(() => {
  if (ORIGINAL_ADMIN_EMAILS === undefined) delete process.env.ADMIN_EMAILS;
  else process.env.ADMIN_EMAILS = ORIGINAL_ADMIN_EMAILS;
});

async function mkUser(tag: string, overrides: Record<string, unknown> = {}) {
  return db.user.create({
    data: {
      email: `${tag}-${Date.now()}-${Math.random()}@spf.test`,
      displayName: tag,
      ...overrides,
    },
  });
}

function jsonReq(url: string, body?: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe("POST /api/auth/set-password", () => {
  it("valid token + 12+ char password: sets passwordHash, marks the token used, creates the password AuthIdentity", async () => {
    const user = await mkUser("valid1");
    const token = await issueSetPasswordToken(user.id, 60);

    const res = await setPasswordRoute(jsonReq("/api/auth/set-password", { token, password: "correct-horse-battery" }));
    expect(res.status).toBe(200);

    const fresh = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(fresh.passwordHash).not.toBeNull();

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const row = await db.passwordSetToken.findUniqueOrThrow({ where: { tokenHash } });
    expect(row.usedAt).not.toBeNull();

    const identity = await db.authIdentity.findUnique({
      where: { provider_subject: { provider: "password", subject: user.id } },
    });
    expect(identity).not.toBeNull();
    expect(identity!.userId).toBe(user.id);
  });

  it("400 for an invalid/used token", async () => {
    const bogus = await setPasswordRoute(jsonReq("/api/auth/set-password", { token: "not-a-real-token", password: "correct-horse-battery" }));
    expect(bogus.status).toBe(400);

    const user = await mkUser("used1");
    const token = await issueSetPasswordToken(user.id, 60);
    const first = await setPasswordRoute(jsonReq("/api/auth/set-password", { token, password: "correct-horse-battery" }));
    expect(first.status).toBe(200);

    const second = await setPasswordRoute(jsonReq("/api/auth/set-password", { token, password: "another-correct-pw" }));
    expect(second.status).toBe(400);
  });

  it("400 on a password-policy violation (< 12 chars)", async () => {
    const user = await mkUser("short1");
    const token = await issueSetPasswordToken(user.id, 60);
    const res = await setPasswordRoute(jsonReq("/api/auth/set-password", { token, password: "short1234" }));
    expect(res.status).toBe(400);

    const fresh = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(fresh.passwordHash).toBeNull();
  });

  it("a password-policy violation must NOT burn the single-use token: it's still unused and works afterward", async () => {
    const user = await mkUser("short2");
    const token = await issueSetPasswordToken(user.id, 60);

    const bad = await setPasswordRoute(jsonReq("/api/auth/set-password", { token, password: "short1234" }));
    expect(bad.status).toBe(400);

    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    const row = await db.passwordSetToken.findUniqueOrThrow({ where: { tokenHash } });
    expect(row.usedAt).toBeNull();

    // The same token must still be usable with a valid password.
    const good = await setPasswordRoute(jsonReq("/api/auth/set-password", { token, password: "correct-horse-battery" }));
    expect(good.status).toBe(200);

    const fresh = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(fresh.passwordHash).not.toBeNull();
  });

  describe("first-admin bootstrap (no token)", () => {
    it("allowed: ADMIN_EMAILS email, no passwordHash, no outstanding token", async () => {
      const email = `bootstrap-${Date.now()}-${Math.random()}@spf.test`;
      process.env.ADMIN_EMAILS = email;
      const user = await mkUser("bootok1", { email });

      const res = await setPasswordRoute(jsonReq("/api/auth/set-password", { email, password: "correct-horse-battery" }));
      expect(res.status).toBe(200);

      const fresh = await db.user.findUniqueOrThrow({ where: { id: user.id } });
      expect(fresh.passwordHash).not.toBeNull();
      const identity = await db.authIdentity.findUnique({
        where: { provider_subject: { provider: "password", subject: user.id } },
      });
      expect(identity).not.toBeNull();
    });

    it("400 for a non-ADMIN_EMAILS email", async () => {
      process.env.ADMIN_EMAILS = "someone-else@spf.test";
      const email = `notadmin-${Date.now()}-${Math.random()}@spf.test`;
      await mkUser("notadmin1", { email });

      const res = await setPasswordRoute(jsonReq("/api/auth/set-password", { email, password: "correct-horse-battery" }));
      expect(res.status).toBe(400);
    });

    it("400 for a user who already has a passwordHash", async () => {
      const email = `hasHash-${Date.now()}-${Math.random()}@spf.test`;
      process.env.ADMIN_EMAILS = email;
      const existingHash = await hashPassword("some-existing-password");
      await mkUser("hashadmin1", { email, passwordHash: existingHash });

      const res = await setPasswordRoute(jsonReq("/api/auth/set-password", { email, password: "correct-horse-battery" }));
      expect(res.status).toBe(400);
    });

    it("400 for a user with an outstanding (unused, unexpired) token", async () => {
      const email = `outstanding-${Date.now()}-${Math.random()}@spf.test`;
      process.env.ADMIN_EMAILS = email;
      const user = await mkUser("outstanding1", { email });
      await issueSetPasswordToken(user.id, 60);

      const res = await setPasswordRoute(jsonReq("/api/auth/set-password", { email, password: "correct-horse-battery" }));
      expect(res.status).toBe(400);
    });

    it("400 when no email is provided and no token is provided", async () => {
      const res = await setPasswordRoute(jsonReq("/api/auth/set-password", { password: "correct-horse-battery" }));
      expect(res.status).toBe(400);
    });
  });
});

describe("POST /api/auth/forgot-password", () => {
  it("known email: issues a token and calls sendEmail with a link", async () => {
    const user = await mkUser("known1");
    const res = await forgotPasswordRoute(jsonReq("/api/auth/forgot-password", { email: user.email }));
    expect(res.status).toBe(200);

    expect(mockedSendEmail).toHaveBeenCalledTimes(1);
    const call = mockedSendEmail.mock.calls[0][0];
    expect(call.to).toEqual([user.email]);
    expect(call.html).toContain("/set-password?token=");
    expect(call.text).toContain("/set-password?token=");

    const tokenCount = await db.passwordSetToken.count({ where: { userId: user.id } });
    expect(tokenCount).toBe(1);
  });

  it("unknown email: still 200, sendEmail NOT called (enumeration-safe)", async () => {
    const email = `nobody-${Date.now()}-${Math.random()}@spf.test`;
    const res = await forgotPasswordRoute(jsonReq("/api/auth/forgot-password", { email }));
    expect(res.status).toBe(200);
    expect(mockedSendEmail).not.toHaveBeenCalled();

    const known = await forgotPasswordRoute(jsonReq("/api/auth/forgot-password", { email }));
    expect(await known.json()).toEqual(await res.json());
  });
});
