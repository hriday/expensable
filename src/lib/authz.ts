import { redirect } from "next/navigation";
import { auth } from "@/auth";

export type RoleString = "EMPLOYEE" | "FINANCE" | "ADMIN" | "AUDITOR";
export type Section = "expenses" | "myspend" | "reports" | "approvals" | "finance" | "admin" | "audit";
export type SessionUser = { id: string; role: RoleString; name?: string | null; email?: string | null };

export class ForbiddenError extends Error {}

// AUDITOR is a real O365 user, and the app assumes every signed-in user can see their own
// Expenses/Reports pages (the (app) layout doesn't special-case a role with neither) - so
// AUDITOR is added to those two lists too. It is deliberately NOT added to approvals/
// finance/admin: an auditor never decides, exports, pays, or administers anything - only
// "audit" (read-only, decided-report history) plus their own harmless expenses/reports.
// "myspend" (Plan 19 - personal spend dashboard) is the same "every signed-in user, always
// self-scoped" story as expenses/reports, so it gets the identical role list.
const SECTION_ROLES: Record<Section, RoleString[]> = {
  expenses: ["EMPLOYEE", "FINANCE", "ADMIN", "AUDITOR"],
  myspend: ["EMPLOYEE", "FINANCE", "ADMIN", "AUDITOR"],
  reports: ["EMPLOYEE", "FINANCE", "ADMIN", "AUDITOR"],
  approvals: ["EMPLOYEE", "FINANCE", "ADMIN"], // gated by hasDirectReports in the UI; page checks too
  finance: ["FINANCE", "ADMIN"],
  admin: ["ADMIN"],
  audit: ["AUDITOR", "FINANCE", "ADMIN"],
};

export function canAccess(role: RoleString, section: Section): boolean {
  return SECTION_ROLES[section].includes(role);
}

export async function requireUser(): Promise<SessionUser> {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  return session.user as SessionUser;
}

export async function requireRole(...roles: RoleString[]): Promise<SessionUser> {
  const user = await requireUser();
  if (!roles.includes(user.role)) throw new ForbiddenError(`requires one of: ${roles.join(", ")}`);
  return user;
}
