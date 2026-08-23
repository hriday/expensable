import { describe, it, expect, afterAll, beforeEach } from "vitest";
import { PrismaClient, Role } from "@prisma/client";
import { resolveOrProvisionUser } from "@/lib/auth/provision";
import { createPreprovisionedUser } from "@/lib/admin-users";

const db = new PrismaClient();
afterAll(() => db.$disconnect());
beforeEach(async () => {
  process.env.ADMIN_EMAILS = "";
  await db.user.deleteMany({ where: { email: { endsWith: "@provlink.test" } } });
});

const ENTRA = "microsoft-entra-id";

describe("resolveOrProvisionUser", () => {
  it("provisions a new user + one AuthIdentity on first Entra sign-in", async () => {
    const u = await resolveOrProvisionUser({
      email: "new@provlink.test",
      emailVerified: true,
      provider: ENTRA,
      subject: "entra-sub-1",
      name: "New Person",
    });
    expect(u.role).toBe(Role.EMPLOYEE);
    expect(u.displayName).toBe("New Person");
    const idents = await db.authIdentity.findMany({ where: { userId: u.id } });
    expect(idents).toHaveLength(1);
    expect(idents[0].provider).toBe(ENTRA);
    expect(idents[0].subject).toBe("entra-sub-1");
  });

  it("links a second provider with the same email to the same user (2 identities, one role)", async () => {
    const first = await resolveOrProvisionUser({
      email: "shared@provlink.test",
      emailVerified: true,
      provider: ENTRA,
      subject: "entra-sub-2",
      name: "Shared Person",
    });
    const second = await resolveOrProvisionUser({
      email: "shared@provlink.test",
      emailVerified: true,
      provider: "google",
      subject: "google-sub-2",
      name: "Shared Person",
    });
    expect(second.id).toBe(first.id);
    const users = await db.user.findMany({ where: { email: "shared@provlink.test" } });
    expect(users).toHaveLength(1);
    const idents = await db.authIdentity.findMany({ where: { userId: first.id }, orderBy: { provider: "asc" } });
    expect(idents.map((i) => i.provider)).toEqual(["google", ENTRA]);
  });

  it("links a pre-provisioned email on first sign-in without creating a new user", async () => {
    const admin = await createPreprovisionedUser(
      await mkAdminId(),
      "pre@provlink.test",
    );
    const linked = await resolveOrProvisionUser({
      email: "PRE@provlink.test",
      emailVerified: true,
      provider: ENTRA,
      subject: "entra-sub-3",
      name: "Pre Person",
    });
    expect(linked.id).toBe(admin.id);
    expect(linked.displayName).toBe("Pre Person");
    const users = await db.user.findMany({ where: { email: "pre@provlink.test" } });
    expect(users).toHaveLength(1);
    const idents = await db.authIdentity.findMany({ where: { userId: admin.id } });
    expect(idents).toHaveLength(1);
  });

  it("grants ADMIN when email is in ADMIN_EMAILS", async () => {
    process.env.ADMIN_EMAILS = "boss@provlink.test, other@x.test";
    const u = await resolveOrProvisionUser({
      email: "Boss@provlink.test",
      emailVerified: true,
      provider: ENTRA,
      subject: "entra-sub-4",
      name: "Boss",
    });
    expect(u.role).toBe(Role.ADMIN);
  });

  // SECURITY INVARIANT: the known-identity branch (re-login, the commonest
  // runtime path) must NEVER downgrade an elevated role back to EMPLOYEE, and
  // must never create a duplicate user or identity. This test has teeth: if
  // provision.ts's branch-1 were changed to write `role: EMPLOYEE` (or to
  // upsert a fresh identity), the role/count assertions below would fail.
  it("preserves an elevated role on re-login and creates no duplicate user/identity", async () => {
    const first = await resolveOrProvisionUser({
      email: "elevated@provlink.test",
      emailVerified: true,
      provider: ENTRA,
      subject: "entra-sub-5",
      name: "Elevated Person",
    });
    // Promote out-of-band (e.g. an admin set them to FINANCE after first login).
    await db.user.update({ where: { id: first.id }, data: { role: Role.FINANCE } });

    const again = await resolveOrProvisionUser({
      email: "elevated@provlink.test",
      emailVerified: true,
      provider: ENTRA,
      subject: "entra-sub-5", // same provider+subject → known-identity branch
      name: "Elevated Renamed",
    });

    expect(again.id).toBe(first.id);
    expect(again.role).toBe(Role.FINANCE); // NOT downgraded to EMPLOYEE
    expect(again.displayName).toBe("Elevated Renamed"); // name still refreshed
    expect(await db.user.count({ where: { email: "elevated@provlink.test" } })).toBe(1);
    expect(await db.authIdentity.count({ where: { userId: first.id } })).toBe(1);
  });

  // Defense-in-depth: resolveOrProvisionUser must never create/link an account for an
  // unverified email even if a future caller forgets to run the signIn gate first.
  it("throws when emailVerified is not true, without creating a user or identity", async () => {
    await expect(
      resolveOrProvisionUser({
        email: "unverified@provlink.test",
        emailVerified: false,
        provider: ENTRA,
        subject: "entra-sub-unverified",
        name: "Unverified Person",
      }),
    ).rejects.toThrow();

    const user = await db.user.findUnique({ where: { email: "unverified@provlink.test" } });
    expect(user).toBeNull();
  });

  // Genuinely exercises provision.ts's branch-3 P2002 recovery. Neither the
  // user nor either identity exists up front, so BOTH concurrent calls fall
  // through branch-1 (no identity) and branch-2 (no user) and race to
  // `db.user.create` on the same unique email: exactly one wins, the other
  // catches P2002 and recovers (findUnique winner + upsert its own identity).
  // Different subjects → two identities linked to the single surviving user.
  it("recovers from a concurrent create race (P2002 catch) → one user, two identities", async () => {
    const [a, b] = await Promise.all([
      resolveOrProvisionUser({
        email: "raced@provlink.test",
        emailVerified: true,
        provider: "google",
        subject: "race-s1",
        name: "Raced Person",
      }),
      resolveOrProvisionUser({
        email: "raced@provlink.test",
        emailVerified: true,
        provider: ENTRA,
        subject: "race-s2",
        name: "Raced Person",
      }),
    ]);

    expect(a.id).toBe(b.id); // both resolved to the single winner
    expect(await db.user.count({ where: { email: "raced@provlink.test" } })).toBe(1);
    const idents = await db.authIdentity.findMany({ where: { userId: a.id }, orderBy: { provider: "asc" } });
    expect(idents.map((i) => `${i.provider}:${i.subject}`)).toEqual([`google:race-s1`, `${ENTRA}:race-s2`]);
  });
});

// createPreprovisionedUser needs a real actor id for the audit log.
async function mkAdminId(): Promise<string> {
  const admin = await db.user.create({
    data: { email: `provlink-admin-${Date.now()}-${Math.random()}@provlink.test`, displayName: "Admin", role: Role.ADMIN },
  });
  return admin.id;
}
