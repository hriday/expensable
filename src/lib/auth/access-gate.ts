import { db } from "@/lib/db";
export function allowedEmailDomains(): string[] {
  return (process.env.ALLOWED_EMAIL_DOMAINS ?? "").split(",").map((d) => d.trim().toLowerCase()).filter(Boolean);
}
export function isBootstrapAdmin(email: string): boolean {
  return (process.env.ADMIN_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean).includes(email.toLowerCase());
}
export async function isOAuthSignInAllowed({ email, emailVerified }: { email: string; emailVerified: boolean }): Promise<boolean> {
  const e = email.trim().toLowerCase();
  if (!e || !emailVerified) return false;                 // OAuth MUST be verified (spec §2)
  const domain = e.split("@")[1] ?? "";
  if (allowedEmailDomains().includes(domain)) return true; // domain path
  return !!(await db.user.findUnique({ where: { email: e }, select: { id: true } })); // invite/known path
}
