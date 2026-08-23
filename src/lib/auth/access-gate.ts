import { db } from "@/lib/db";
export function allowedEmailDomains(): string[] {
  return (process.env.ALLOWED_EMAIL_DOMAINS ?? "").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
}
export function isBootstrapAdmin(email: string): boolean {
  return (process.env.ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean).includes(email.toLowerCase());
}
export async function isOAuthSignInAllowed({ email, emailVerified }: { email: string; emailVerified: boolean }): Promise<boolean> {
  if (typeof email !== "string" || !email) return false;   // no throwing on absent/non-string email
  if (emailVerified !== true) return false;                // OAuth MUST be strictly verified (spec §2) — no truthy coercion
  const e = email.trim().toLowerCase();
  if (!e) return false;
  const parts = e.split("@");
  if (parts.length !== 2 || !parts[1]) return false;        // reject malformed / multi-@ / @-less emails
  const domain = parts[1];
  if (allowedEmailDomains().includes(domain)) return true;  // domain path
  return !!(await db.user.findUnique({ where: { email: e }, select: { id: true } })); // invite/known path
}
