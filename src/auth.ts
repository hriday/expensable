import NextAuth from "next-auth";
import type { Account, Profile } from "next-auth";
import { authConfig, isDevBypassEnabled } from "@/auth.config";
import { isOAuthSignInAllowed } from "@/lib/auth/access-gate";
import { resolveOrProvisionUser } from "@/lib/auth/provision";
import { db } from "@/lib/db";
import { resolveSessionUser } from "@/lib/session-user";

function isOAuthAccount(account: Account | null | undefined): boolean {
  return account?.type === "oidc" || account?.type === "oauth";
}

// Normalize an OAuth provider's profile to the fields we gate/provision on.
// Entra doesn't emit an `email_verified` claim — a successfully-authenticated
// tenant account is treated as verified, and its email may arrive as
// `preferred_username`. Google/generic OIDC carry a real `email_verified`.
function deriveOAuthIdentity(account: Account, profile: Profile) {
  const p = profile as {
    email?: string;
    preferred_username?: string;
    oid?: string;
    sub?: string;
    name?: string;
    email_verified?: boolean;
  };
  if (account.provider === "microsoft-entra-id") {
    const email = String(p.email ?? p.preferred_username ?? "");
    return { email, emailVerified: true, subject: subjectOrEmpty(p.oid ?? p.sub), name: String(p.name ?? email) };
  }
  // Google + generic OIDC
  const email = String(p.email ?? "");
  return { email, emailVerified: p.email_verified === true, subject: subjectOrEmpty(p.sub), name: String(p.name ?? email) };
}

// A missing/blank stable subject must NOT collapse to the literal string
// "undefined" (which would silently coalesce distinct subject-less accounts
// onto one AuthIdentity). Return "" so callers can treat it as no-subject and
// refuse the sign-in.
function subjectOrEmpty(subject: unknown): string {
  return typeof subject === "string" && subject.trim() !== "" ? subject : "";
}

export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  callbacks: {
    async signIn({ account, profile }) {
      // Deny-by-default access gate for OAuth providers (spec §2). Credentials
      // providers (dev-bypass now; password in a later task) are gated in their
      // own `authorize`, so they pass through here.
      if (isOAuthAccount(account) && account && profile) {
        const { email, emailVerified, subject } = deriveOAuthIdentity(account, profile);
        if (!subject) return false; // no stable provider subject → refuse (deny-by-default)
        return isOAuthSignInAllowed({ email, emailVerified });
      }
      return true;
    },
    async jwt({ token, profile, account, trigger }) {
      if (trigger === "signIn" && account?.provider === "dev-bypass" && isDevBypassEnabled()) {
        // Dev-only: resolve to an existing user by email. Never creates
        // users here — an unknown email just falls through with the token
        // unchanged, which yields a session with no userId/role (unusable,
        // and intentionally so).
        const email = String(token.email ?? "").toLowerCase();
        const user = email ? await db.user.findUnique({ where: { email } }) : null;
        if (user) {
          token.userId = user.id;
          token.role = user.role;
        }
        return token;
      }
      if (trigger === "signIn" && isOAuthAccount(account) && account && profile) {
        const { email, emailVerified, subject, name } = deriveOAuthIdentity(account, profile);
        if (!subject) return token; // no stable subject → don't provision (signIn already refused)
        const user = await resolveOrProvisionUser({
          email,
          emailVerified,
          provider: account.provider,
          subject,
          name,
        });
        token.userId = user.id;
        token.role = user.role;
      }
      return token;
    },
    async session({ session, token }) {
      // M4 (session revocation, Plan 23 batch 5): see src/lib/session-user.ts's
      // resolveSessionUser docstring for the full rationale — this deliberately never falls
      // back to token.role/token.userId when the row is missing/disabled.
      const resolved = await resolveSessionUser(token.userId as string | undefined);
      session.user.id = resolved.id;
      session.user.role = resolved.role;
      return session;
    },
  },
});
