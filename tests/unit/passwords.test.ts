import { describe, it, expect } from "vitest";

// Task 5 (pluggable auth, Spec B): argon2id password hashing + policy.

import { hashPassword, verifyPassword, assertPasswordPolicy } from "@/lib/auth/passwords";

describe("hashPassword / verifyPassword", () => {
  it("verifies true for the right password and false for the wrong one", async () => {
    const pw = "correct horse battery staple";
    const hash = await hashPassword(pw);

    expect(await verifyPassword(hash, pw)).toBe(true);
    expect(await verifyPassword(hash, "wrong password entirely")).toBe(false);
  });
});

describe("assertPasswordPolicy", () => {
  it("throws for passwords shorter than 12 characters", () => {
    expect(() => assertPasswordPolicy("short")).toThrow(/12/);
  });

  it("passes for a 12+ character password", () => {
    expect(() => assertPasswordPolicy("longenoughpw")).not.toThrow();
  });
});
