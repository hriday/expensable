import type { NextAuthConfig } from "next-auth";
import MicrosoftEntraID from "next-auth/providers/microsoft-entra-id";
import Credentials from "next-auth/providers/credentials";

// Edge-safe config: no Prisma-touching imports here. Used directly by
// src/middleware.ts (which runs on the Edge runtime) and spread into the
// full config in src/auth.ts (which adds the Prisma-backed callbacks).

// DEV-ONLY escape hatch so the app can be clicked through locally without an
// Azure app registration. Requires NODE_ENV !== "production" in addition to
// the explicit opt-in env var — but NODE_ENV is runtime-flippable, NOT a
// build-time constant baked into the image: docker-compose.prod.yml sources
// it from `env_file: .env` (the `environment:` block doesn't re-pin it),
// which overrides the production image's baked `ENV NODE_ENV=production`.
// So this check alone does NOT make the bypass structurally inert on a prod
// image — two operator mistakes (NODE_ENV=development + AUTH_DEV_BYPASS=1 in
// a prod .env) activate it. src/lib/env.ts's assertRequiredEnv() adds a hard
// boot-time failure for that combination (M5); treat this comment as the gate
// this file provides, not a claim that it's the only line of defense.
export function isDevBypassEnabled(): boolean {
  return process.env.AUTH_DEV_BYPASS === "1" && process.env.NODE_ENV !== "production";
}
export const devBypassEnabled = isDevBypassEnabled();

const providers: NextAuthConfig["providers"] = [
  MicrosoftEntraID({
    clientId: process.env.AUTH_MICROSOFT_ENTRA_ID_ID,
    clientSecret: process.env.AUTH_MICROSOFT_ENTRA_ID_SECRET,
    issuer: process.env.AUTH_MICROSOFT_ENTRA_ID_ISSUER, // pins the tenant
  }),
];

if (isDevBypassEnabled()) {
  providers.push(
    Credentials({
      id: "dev-bypass",
      name: "Development sign-in",
      credentials: {
        email: { label: "Email", type: "email" },
      },
      // No db access here — this file must stay edge-safe. The email is
      // returned as-is; src/auth.ts resolves it to a real user (or not) in
      // the jwt callback, which is allowed to touch Prisma.
      async authorize(credentials) {
        const email = credentials?.email;
        if (typeof email !== "string" || !email) return null;
        return { email };
      },
    })
  );
}

export const authConfig = {
  providers,
  // M4 (session revocation, Plan 23 batch 5): previously unset (Auth.js default is a 30-day
  // maxAge with no updateAge-driven rolling refresh cadence specified here) - an offboarded
  // or disabled account's JWT kept working for up to 30 days regardless. 8h maxAge bounds the
  // blast radius of a stolen/leftover token; 15m updateAge means an active session's cookie
  // gets silently re-issued (extending the 8h window) roughly every 15 minutes of use rather
  // than on every single request, matching Auth.js's own "avoid excessive writes" guidance.
  // The actual disabled/deleted-user revocation check lives in the session callback
  // (src/auth.ts) - this only bounds how long a JWT can be replayed before that check is
  // even consulted again.
  session: { strategy: "jwt", maxAge: 60 * 60 * 8, updateAge: 60 * 15 },
  // M9 (CSRF hardening, Plan 23 batch 7): pin the session cookie's sameSite/httpOnly
  // explicitly rather than leaning on the Auth.js defaults silently. These ARE the current
  // defaults — the point is to make the CSRF-relevant posture explicit and audit-stable
  // alongside the origin check (src/lib/api-route.ts). `secure` and the `__Secure-` name
  // prefix are deliberately left to Auth.js's own `useSecureCookies` derivation (https
  // AUTH_URL => secure in prod): the cookies config is DEEP-merged with the defaults, and
  // overriding `secure` here independently of the name prefix would risk a `__Secure-`
  // name / non-secure-flag mismatch that browsers reject (breaking sign-in).
  cookies: {
    sessionToken: {
      options: { httpOnly: true, sameSite: "lax", path: "/" },
    },
  },
  pages: { signIn: "/login" },
} satisfies NextAuthConfig;
