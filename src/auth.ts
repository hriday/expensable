import NextAuth from "next-auth";
import type { Account, Profile } from "next-auth";
import { authConfig, buildProviders, isDevBypassEnabled } from "@/auth.config";
import { isOAuthSignInAllowed } from "@/lib/auth/access-gate";
import { authorizePassword } from "@/lib/auth/password-login";
import { resolveOrProvisionUser } from "@/lib/auth/provision";
import { db } from "@/lib/db";
import { resolveSessionUser } from "@/lib/session-user";

// This file is Node-only (never imported by src/middleware.ts, which uses @/auth.config's
// edge-safe authConfig directly), so it's safe to import @/lib/auth/password-login (and
// transitively @/lib/db) here at the top level. Rebuilding the provider list with the real
// passwordAuthorize wired in is what gives the "password" Credentials provider actual
// behavior for the /api/auth/callback/password route handled by this file's `handlers` —
// see buildProviders' doc comment in src/auth.config.ts for why this indirection (rather
// than a dynamic import inside authorize()) is what's actually edge-safe here.
const providers = buildProviders(authorizePassword);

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
  providers,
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
    async jwt({ token, profile, account, trigger, user }) {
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
      if (trigger === "signIn" && account?.provider === "password" && user?.id) {
        // authorizePassword (src/lib/auth/password-login.ts) already verified the password
        // and upserted the "password" AuthIdentity — the only thing left is resolving the
        // role for the session token. `user` here is the object authorize() returned
        // (our `{ id, email }`).
        const dbUser = await db.user.findUnique({ where: { id: user.id } });
        if (dbUser) {
          token.userId = dbUser.id;
          token.role = dbUser.role;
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
