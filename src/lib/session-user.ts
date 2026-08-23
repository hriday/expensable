import { db } from "@/lib/db";
import type { RoleString } from "@/lib/authz";

export type ResolvedSessionUser = { id: string; role: RoleString };

// M4 (session revocation, Plan 23 batch 5): the actual logic behind the NextAuth `session`
// callback (src/auth.ts), pulled out into its own module so it's testable without invoking
// NextAuth's own machinery. Re-reads role AND disabled fresh from the DB on every call (not
// just role, as before this fix) so a role change still takes effect without re-login, and a
// deleted/disabled account is caught here too — deliberately never falls back to the JWT's
// own `token.role`/`token.userId` claim on the missing/disabled path: a user deleted or
// disabled mid-session must stop working immediately, not keep riding a stale token claim
// until it expires.
//
// Returns `{ id: "", role: "EMPLOYEE" }` (never throws) when `tokenUserId` is missing, the
// row no longer exists, or `disabled` is true — an empty `id` makes every one of this
// codebase's `!session?.user?.id` checks (requireUser, every API route's own guard) treat the
// session exactly like "not signed in". `role: "EMPLOYEE"` on that path is inert (never
// reachable in an authz decision, since every check gates on `id` first) — it's set only so
// `session.user.role` always has a well-typed value.
export async function resolveSessionUser(tokenUserId: string | undefined): Promise<ResolvedSessionUser> {
  const u = tokenUserId ? await db.user.findUnique({ where: { id: tokenUserId }, select: { role: true, disabled: true } }) : null;
  if (!u || u.disabled) {
    return { id: "", role: "EMPLOYEE" };
  }
  return { id: tokenUserId!, role: u.role };
}
