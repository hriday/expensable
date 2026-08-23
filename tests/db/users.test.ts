import { describe, it, expect, afterAll, beforeEach } from "vitest";
import { PrismaClient, Role } from "@prisma/client";
import { syncUserFromEntra } from "@/lib/users";

const db = new PrismaClient();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  await db.user.deleteMany({ where: { email: { endsWith: "@jit.test" } } });
});

describe("syncUserFromEntra", () => {
  it("creates an EMPLOYEE on first login", async () => {
    const u = await syncUserFromEntra({ oid: "jit-1", email: "a@jit.test", name: "A Person" });
    expect(u.role).toBe(Role.EMPLOYEE);
    expect(u.displayName).toBe("A Person");
  });

  it("grants ADMIN when email is in ADMIN_EMAILS", async () => {
    process.env.ADMIN_EMAILS = "boss@jit.test, other@x.test";
    const u = await syncUserFromEntra({ oid: "jit-2", email: "Boss@jit.test", name: "Boss" });
    expect(u.role).toBe(Role.ADMIN);
  });

  it("links a pre-provisioned user by email on first login", async () => {
    const pre = await db.user.create({
      data: { email: "boss2@jit.test", displayName: "boss2@jit.test" },
    });
    const linked = await syncUserFromEntra({ oid: "jit-pre-1", email: "Boss2@jit.test", name: "Boss Two" });
    expect(linked.id).toBe(pre.id);
    expect(linked.entraOid).toBe("jit-pre-1");
    expect(linked.displayName).toBe("Boss Two");
  });

  it("is idempotent and refreshes name/email by oid without downgrading role", async () => {
    process.env.ADMIN_EMAILS = "";
    const first = await syncUserFromEntra({ oid: "jit-3", email: "c@jit.test", name: "C" });
    await db.user.update({ where: { id: first.id }, data: { role: Role.FINANCE } });
    const again = await syncUserFromEntra({ oid: "jit-3", email: "c-renamed@jit.test", name: "C Renamed" });
    expect(again.id).toBe(first.id);
    expect(again.role).toBe(Role.FINANCE);
    expect(again.email).toBe("c-renamed@jit.test");
  });

  it("handles concurrent first logins for the same new user without throwing", async () => {
    const [a, b] = await Promise.all([
      syncUserFromEntra({ oid: "jit-4", email: "d@jit.test", name: "D" }),
      syncUserFromEntra({ oid: "jit-4", email: "d@jit.test", name: "D" }),
    ]);
    expect(a.id).toBe(b.id);
  });
});
