import NextAuth from "next-auth";
import { authConfig, isDevBypassEnabled } from "@/auth.config";
import { syncUserFromEntra } from "@/lib/users";
import { db } from "@/lib/db";
import { resolveSessionUser } from "@/lib/session-user";

export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  callbacks: {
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
      if (trigger === "signIn" && profile) {
        const user = await syncUserFromEntra({
          oid: String(profile.oid ?? profile.sub),
          email: String(profile.email ?? profile.preferred_username),
          name: String(profile.name ?? profile.email),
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
