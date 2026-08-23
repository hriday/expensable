import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, Role } from "@prisma/client";
import { updateUserAdmin, createPreprovisionedUser } from "@/lib/admin-users";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, role: Role = Role.EMPLOYEE) {
  return db.user.create({
    data: { email: `${tag}-${Date.now()}-${Math.random()}@adm.test`, displayName: tag, role },
  });
}

describe("updateUserAdmin", () => {
  it("assigns a manager and writes an audit log", async () => {
    const admin = await mkUser("admin", Role.ADMIN);
    const mgr = await mkUser("mgr");
    const emp = await mkUser("emp");
    const updated = await updateUserAdmin(admin.id, emp.id, { managerId: mgr.id });
    expect(updated.managerId).toBe(mgr.id);
    const log = await db.auditLog.findFirst({ where: { targetId: emp.id, action: "user.admin_update" } });
    expect(log?.actorId).toBe(admin.id);
  });

  it("rejects self-management", async () => {
    const admin = await mkUser("admin2", Role.ADMIN);
    const emp = await mkUser("emp2");
    await expect(updateUserAdmin(admin.id, emp.id, { managerId: emp.id })).rejects.toThrow(/own manager/);
  });

  it("rejects unknown manager ids and updates role", async () => {
    const admin = await mkUser("admin3", Role.ADMIN);
    const emp = await mkUser("emp3");
    await expect(updateUserAdmin(admin.id, emp.id, { managerId: "nope" })).rejects.toThrow(/manager not found/i);
    const updated = await updateUserAdmin(admin.id, emp.id, { role: "FINANCE" });
    expect(updated.role).toBe(Role.FINANCE);
  });

  it("pre-provisions a user by email (no linked identity until first login) and audits it", async () => {
    const admin = await mkUser("admin4", Role.ADMIN);
    const email = `pre-${Date.now()}@adm.test`;
    const user = await createPreprovisionedUser(admin.id, ` ${email.toUpperCase()} `);
    expect(user.email).toBe(email);
    expect(await db.authIdentity.count({ where: { userId: user.id } })).toBe(0);
    expect(user.displayName).toBe(email);
    expect(user.role).toBe(Role.EMPLOYEE);
    const log = await db.auditLog.findFirst({ where: { targetId: user.id, action: "user.preprovision" } });
    expect(log?.actorId).toBe(admin.id);
  });

  it("rejects duplicate and invalid emails on pre-provision", async () => {
    const admin = await mkUser("admin5", Role.ADMIN);
    const existing = await mkUser("emp5");
    await expect(createPreprovisionedUser(admin.id, existing.email)).rejects.toThrow(/already exists/i);
    await expect(createPreprovisionedUser(admin.id, "not-an-email")).rejects.toThrow(/invalid email/i);
  });

  it("rejects 2-hop management cycle (A→B→A)", async () => {
    const admin = await mkUser("admin6", Role.ADMIN);
    const userA = await mkUser("userA");
    const userB = await mkUser("userB");
    // Set A's manager to B
    await updateUserAdmin(admin.id, userA.id, { managerId: userB.id });
    // Try to set B's manager to A (would create cycle)
    await expect(updateUserAdmin(admin.id, userB.id, { managerId: userA.id })).rejects.toThrow(/cycle/i);
  });

  it("rejects 3-hop management cycle (A→B→C→A)", async () => {
    const admin = await mkUser("admin7", Role.ADMIN);
    const userA = await mkUser("userA2");
    const userB = await mkUser("userB2");
    const userC = await mkUser("userC2");
    // Set A→B, B→C
    await updateUserAdmin(admin.id, userA.id, { managerId: userB.id });
    await updateUserAdmin(admin.id, userB.id, { managerId: userC.id });
    // Try to set C's manager to A (would create A→B→C→A cycle)
    await expect(updateUserAdmin(admin.id, userC.id, { managerId: userA.id })).rejects.toThrow(/cycle/i);
  });

  it("rejects demoting the sole admin", async () => {
    const admin = await mkUser("admin8", Role.ADMIN);
    // Ensure isolation: demote any admins created by earlier tests so this one is truly the sole admin.
    await db.user.updateMany({ where: { role: Role.ADMIN, id: { not: admin.id } }, data: { role: Role.EMPLOYEE } });
    await expect(updateUserAdmin(admin.id, admin.id, { role: "FINANCE" })).rejects.toThrow(/last admin/);
  });

  it("allows demoting an admin when another admin exists, and audits it", async () => {
    const admin = await mkUser("admin9", Role.ADMIN);
    const otherAdmin = await mkUser("admin10", Role.ADMIN);
    const updated = await updateUserAdmin(admin.id, otherAdmin.id, { role: "FINANCE" });
    expect(updated.role).toBe(Role.FINANCE);
    const log = await db.auditLog.findFirst({ where: { targetId: otherAdmin.id, action: "user.admin_update" } });
    expect(log?.actorId).toBe(admin.id);
  });

  it("allows promoting an employee to admin", async () => {
    const admin = await mkUser("admin11", Role.ADMIN);
    const emp = await mkUser("emp11");
    const updated = await updateUserAdmin(admin.id, emp.id, { role: "ADMIN" });
    expect(updated.role).toBe(Role.ADMIN);
  });

  it("assigns a department and writes an audit log", async () => {
    const admin = await mkUser("admin12", Role.ADMIN);
    const emp = await mkUser("emp12");
    const dept = await db.department.create({ data: { code: `AU${Math.floor(Math.random() * 1_000_000)}`, name: "Test Dept" } });
    const updated = await updateUserAdmin(admin.id, emp.id, { departmentId: dept.id });
    expect(updated.departmentId).toBe(dept.id);
    const log = await db.auditLog.findFirst({ where: { targetId: emp.id, action: "user.admin_update" } });
    expect(log?.detail).toEqual({ departmentId: dept.id });
  });

  it("rejects an unknown department id", async () => {
    const admin = await mkUser("admin13", Role.ADMIN);
    const emp = await mkUser("emp13");
    await expect(updateUserAdmin(admin.id, emp.id, { departmentId: "does-not-exist" })).rejects.toThrow(/department not found/i);
  });

  // M4 (Plan 23 batch 5): admin disable/enable toggle + self-disable lockout guard.
  it("rejects an admin disabling their own account", async () => {
    const admin = await mkUser("admin15", Role.ADMIN);
    await expect(updateUserAdmin(admin.id, admin.id, { disabled: true })).rejects.toThrow(/cannot disable your own account/);
    const fresh = await db.user.findUniqueOrThrow({ where: { id: admin.id } });
    expect(fresh.disabled).toBe(false);
  });

  it("allows an admin to disable and re-enable a different user, and audits it", async () => {
    const admin = await mkUser("admin16", Role.ADMIN);
    const emp = await mkUser("emp16");
    const disabled = await updateUserAdmin(admin.id, emp.id, { disabled: true });
    expect(disabled.disabled).toBe(true);
    const log = await db.auditLog.findFirst({ where: { targetId: emp.id, action: "user.admin_update" }, orderBy: { createdAt: "desc" } });
    expect(log?.detail).toMatchObject({ disabled: true });

    const reenabled = await updateUserAdmin(admin.id, emp.id, { disabled: false });
    expect(reenabled.disabled).toBe(false);
  });

  it("clears a department assignment back to null ('No department' must be settable)", async () => {
    const admin = await mkUser("admin14", Role.ADMIN);
    const emp = await mkUser("emp14");
    const dept = await db.department.create({ data: { code: `AU${Math.floor(Math.random() * 1_000_000)}`, name: "Test Dept 2" } });
    await updateUserAdmin(admin.id, emp.id, { departmentId: dept.id });
    const cleared = await updateUserAdmin(admin.id, emp.id, { departmentId: null });
    expect(cleared.departmentId).toBeNull();
  });
});
