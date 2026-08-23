import { Role, User } from "@prisma/client";
import { db } from "@/lib/db";
import type { RoleString } from "@/lib/authz";
import { issueSetPasswordToken } from "@/lib/auth/password-token";
import { sendEmail } from "@/lib/email/smtp2go";

const INVITE_TOKEN_TTL_MINUTES = 60 * 24;

async function hasCycle(proposedManagerId: string, targetId: string): Promise<boolean> {
  let current = proposedManagerId;
  const maxHops = 100;
  for (let i = 0; i < maxHops; i++) {
    if (current === targetId) return true;
    const user = await db.user.findUnique({ where: { id: current }, select: { managerId: true } });
    if (!user || !user.managerId) break;
    current = user.managerId;
  }
  return false;
}

export async function updateUserAdmin(
  actorId: string,
  targetId: string,
  patch: { role?: RoleString; managerId?: string | null; departmentId?: string | null; disabled?: boolean }
): Promise<User> {
  if (patch.managerId === targetId) throw new Error("a user cannot be their own manager");
  // M4 (session revocation, Plan 23 batch 5): an ADMIN disabling their OWN account would
  // lock themselves out immediately (the session callback treats `disabled` as
  // unauthenticated on the very next session read) with no other admin necessarily able to
  // undo it in time — block outright rather than trying to special-case "unless they're the
  // last admin" (self-disable is never a legitimate action; another admin, or this same
  // admin from a still-valid session before the change, should do it instead).
  if (patch.disabled === true && targetId === actorId) {
    throw new Error("cannot disable your own account");
  }
  if (patch.role && patch.role !== "ADMIN") {
    const target = await db.user.findUnique({ where: { id: targetId }, select: { role: true } });
    if (target?.role === "ADMIN") {
      const admins = await db.user.count({ where: { role: "ADMIN" } });
      if (admins <= 1) throw new Error("cannot demote the last admin");
    }
  }
  if (patch.managerId) {
    const mgr = await db.user.findUnique({ where: { id: patch.managerId } });
    if (!mgr) throw new Error("manager not found");
    const wouldCycle = await hasCycle(patch.managerId, targetId);
    if (wouldCycle) throw new Error("assignment would create a management cycle");
  }
  // Department (Plan 13 Task 2) is nullable — "No department" (patch.departmentId: null) is
  // a legal, always-allowed assignment; only a non-null id needs to resolve to a real row.
  if (patch.departmentId !== undefined && patch.departmentId !== null) {
    const dept = await db.department.findUnique({ where: { id: patch.departmentId } });
    if (!dept) throw new Error("department not found");
  }
  const data: { role?: Role; managerId?: string | null; departmentId?: string | null; disabled?: boolean } = {};
  if (patch.role) data.role = patch.role as Role;
  if (patch.managerId !== undefined) data.managerId = patch.managerId;
  if (patch.departmentId !== undefined) data.departmentId = patch.departmentId;
  if (patch.disabled !== undefined) data.disabled = patch.disabled;
  const [updated] = await db.$transaction([
    db.user.update({ where: { id: targetId }, data }),
    db.auditLog.create({
      data: { actorId, action: "user.admin_update", targetType: "User", targetId, detail: patch },
    }),
  ]);
  return updated;
}

export async function createPreprovisionedUser(
  actorId: string,
  email: string,
  displayName?: string
): Promise<User> {
  const normalized = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(normalized)) throw new Error("invalid email");
  const existing = await db.user.findUnique({ where: { email: normalized } });
  if (existing) throw new Error("a user with that email already exists");
  const user = await db.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: { email: normalized, displayName: displayName?.trim() || normalized },
    });
    await tx.auditLog.create({
      data: { actorId, action: "user.preprovision", targetType: "User", targetId: created.id, detail: { email: normalized } },
    });
    return created;
  });

  // Invite email (Task 8, Spec B): issued/sent AFTER the transaction commits, so a send
  // failure never rolls back the user row — the admin can always resend/share a link later.
  // sendEmail already no-ops safely when SMTP2GO_API_KEY is unset, so calling it
  // unconditionally is safe; still wrapped so an unexpected send failure can never surface as
  // a 500 from what is otherwise a successfully-completed pre-provision.
  try {
    const token = await issueSetPasswordToken(user.id, INVITE_TOKEN_TTL_MINUTES);
    const base = process.env.APP_URL ?? process.env.AUTH_URL ?? "";
    const link = `${base}/set-password?token=${token}`;
    await sendEmail({
      to: [user.email],
      subject: "You've been invited to Expensable",
      html: `<p>You've been invited to Expensable. Set your password to get started:</p><p><a href="${link}">${link}</a></p><p>This link expires in 24 hours.</p>`,
      text: `You've been invited to Expensable. Set your password to get started:\n\n${link}\n\nThis link expires in 24 hours.`,
    });
  } catch (e) {
    console.warn("[admin-users] invite email failed:", e instanceof Error ? e.message : e);
  }

  return user;
}
