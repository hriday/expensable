import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Task 2 (pluggable auth, Spec B): deny-by-default OAuth access gate.
// OAuth sign-in requires email_verified, then admits on domain-allow OR an
// existing User row (invite/known path). Mock @/lib/db so no real DB is needed.

vi.mock("@/lib/db", () => ({
  db: { user: { findUnique: vi.fn(async () => null) } },
}));

import { db } from "@/lib/db";
import { allowedEmailDomains, isBootstrapAdmin, isOAuthSignInAllowed } from "@/lib/auth/access-gate";

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  vi.mocked(db.user.findUnique).mockReset();
  vi.mocked(db.user.findUnique).mockResolvedValue(null as never);
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
});

describe("allowedEmailDomains", () => {
  it("parses, trims, and lowercases ALLOWED_EMAIL_DOMAINS", () => {
    process.env.ALLOWED_EMAIL_DOMAINS = " Acme.com, Example.org ";
    expect(allowedEmailDomains()).toEqual(["acme.com", "example.org"]);
  });

  it("returns an empty array when unset", () => {
    delete process.env.ALLOWED_EMAIL_DOMAINS;
    expect(allowedEmailDomains()).toEqual([]);
  });
});

describe("isBootstrapAdmin", () => {
  it("reads ADMIN_EMAILS case-insensitively", () => {
    process.env.ADMIN_EMAILS = "Admin@Acme.com, other@acme.com";
    expect(isBootstrapAdmin("admin@acme.com")).toBe(true);
    expect(isBootstrapAdmin("ADMIN@ACME.COM")).toBe(true);
    expect(isBootstrapAdmin("nobody@acme.com")).toBe(false);
  });

  it("returns false when ADMIN_EMAILS is unset", () => {
    delete process.env.ADMIN_EMAILS;
    expect(isBootstrapAdmin("admin@acme.com")).toBe(false);
  });
});

describe("isOAuthSignInAllowed", () => {
  beforeEach(() => {
    process.env.ALLOWED_EMAIL_DOMAINS = "acme.com";
  });

  it("admits a verified email on an allowed domain", async () => {
    await expect(isOAuthSignInAllowed({ email: "x@acme.com", emailVerified: true })).resolves.toBe(true);
  });

  it("denies an unverified email even on an allowed domain", async () => {
    await expect(isOAuthSignInAllowed({ email: "x@acme.com", emailVerified: false })).resolves.toBe(false);
  });

  it("denies a verified email on a non-allowed domain with no existing user", async () => {
    vi.mocked(db.user.findUnique).mockResolvedValue(null as never);
    await expect(isOAuthSignInAllowed({ email: "x@other.com", emailVerified: true })).resolves.toBe(false);
  });

  it("admits a verified email on a non-allowed domain when a User row already exists", async () => {
    vi.mocked(db.user.findUnique).mockResolvedValue({ id: "u1" } as never);
    await expect(isOAuthSignInAllowed({ email: "x@other.com", emailVerified: true })).resolves.toBe(true);
    expect(db.user.findUnique).toHaveBeenCalledWith({ where: { email: "x@other.com" }, select: { id: true } });
  });

  it("does not throw and returns false for an absent/empty email", async () => {
    await expect(isOAuthSignInAllowed({ email: undefined as unknown as string, emailVerified: true })).resolves.toBe(false);
    await expect(isOAuthSignInAllowed({ email: "", emailVerified: true })).resolves.toBe(false);
  });

  it("denies emailVerified passed as the string \"false\" (must be strict === true, no truthy coercion)", async () => {
    await expect(
      isOAuthSignInAllowed({ email: "x@acme.com", emailVerified: "false" as unknown as boolean }),
    ).resolves.toBe(false);
  });

  it("admits a boolean-true, domain-allowed, mixed-case email case-insensitively", async () => {
    await expect(isOAuthSignInAllowed({ email: "User@ACME.com", emailVerified: true })).resolves.toBe(true);
  });

  it("denies a malformed multi-@ email", async () => {
    await expect(isOAuthSignInAllowed({ email: "a@b@acme.com", emailVerified: true })).resolves.toBe(false);
  });

  // Spec §7 takeover-prevention: an unverified second-provider email matching a known user
  // must NOT link. The emailVerified check must short-circuit BEFORE the existing-user lookup
  // — asserted here by never letting db.user.findUnique resolve to a matching row AND
  // confirming it's not even called, proving the email never reaches the existing-user path.
  it("denies an unverified email even when it matches an existing user (no linking on takeover attempt)", async () => {
    vi.mocked(db.user.findUnique).mockResolvedValue({ id: "existing-user-1" } as never);
    await expect(isOAuthSignInAllowed({ email: "x@other.com", emailVerified: false })).resolves.toBe(false);
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });
});
