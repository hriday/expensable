import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, Role } from "@prisma/client";
import { resolveSessionUser } from "@/lib/session-user";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, overrides: Record<string, unknown> = {}) {
  return db.user.create({
    data: {
      entraOid: `su-${tag}-${Date.now()}-${Math.random()}`,
      email: `su-${tag}-${Date.now()}-${Math.random()}@su.test`,
      displayName: tag,
      ...overrides,
    },
  });
}

// M4 (Plan 23 batch 5): resolveSessionUser is the logic behind the NextAuth `session`
// callback (src/auth.ts) — an offboarded/disabled account's session must yield no user.id
// (never fall back to the JWT's own stale role claim) so every `!session?.user?.id` check
// in the codebase treats it as unauthenticated.
describe("resolveSessionUser", () => {
  it("resolves a normal, enabled user's fresh role", async () => {
    const user = await mkUser("normal", { role: Role.FINANCE });
    const resolved = await resolveSessionUser(user.id);
    expect(resolved).toEqual({ id: user.id, role: "FINANCE" });
  });

  it("picks up a role change without re-login", async () => {
    const user = await mkUser("rolechange", { role: Role.EMPLOYEE });
    await db.user.update({ where: { id: user.id }, data: { role: Role.ADMIN } });
    const resolved = await resolveSessionUser(user.id);
    expect(resolved.role).toBe("ADMIN");
  });

  it("returns an empty id for a disabled user — never falls back to a stale role", async () => {
    const user = await mkUser("disabled", { role: Role.ADMIN, disabled: true });
    const resolved = await resolveSessionUser(user.id);
    expect(resolved.id).toBe("");
  });

  it("returns an empty id for a deleted/unknown user id", async () => {
    const resolved = await resolveSessionUser("does-not-exist");
    expect(resolved.id).toBe("");
  });

  it("returns an empty id when tokenUserId is undefined", async () => {
    const resolved = await resolveSessionUser(undefined);
    expect(resolved.id).toBe("");
  });

  it("re-enabling a user restores a normal session on the next read", async () => {
    const user = await mkUser("reenable", { role: Role.FINANCE, disabled: true });
    expect((await resolveSessionUser(user.id)).id).toBe("");
    await db.user.update({ where: { id: user.id }, data: { disabled: false } });
    const resolved = await resolveSessionUser(user.id);
    expect(resolved).toEqual({ id: user.id, role: "FINANCE" });
  });
});
