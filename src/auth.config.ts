import type { NextAuthConfig } from "next-auth";
import MicrosoftEntraID from "next-auth/providers/microsoft-entra-id";
import Google from "next-auth/providers/google";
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

// Builds the provider list from env at call time (not module-eval time), so
// it's testable by mutating process.env and re-invoking rather than needing
// to reload the module. All OAuth/OIDC providers built here (Entra, Google,
// generic OIDC) flow through the SAME signIn/jwt gate + provisioning path in
// src/auth.ts (isOAuthSignInAllowed / resolveOrProvisionUser, keyed off
// account.provider + profile) — no per-provider gate code is needed here.
// Optional override for the "password" Credentials provider's real authorize logic.
// Deliberately passed in by the CALLER rather than imported here: src/lib/auth/password-login.ts
// (and, transitively, @/lib/db + ioredis/BullMQ via @/lib/rate-limit) turned out to bundle
// into the Edge middleware chunk even behind a `await import(...)` inside authorize() — the
// Next.js Edge Runtime target has no runtime chunk-loading mechanism, so webpack still
// statically traces and inlines every dynamic import reachable from this file's module
// graph when building the Edge bundle for src/middleware.ts (confirmed by `npm run build`
// failing with `node:diagnostics_channel is not handled by plugins` once a dynamic import
// was tried here). Keeping this parameter as the ONLY channel into the real authorize — never
// an import, dynamic or otherwise, anywhere in this file — is what actually keeps this
// edge-safe. src/auth.ts (Node-only; never imported by src/middleware.ts) calls
// buildProviders(authorizePassword) to get the real behavior; src/middleware.ts calls
// buildProviders() with no argument, so its "password" provider's authorize always returns
// null (harmless — middleware never receives a sign-in POST; only the route handler wired
// through src/auth.ts's handlers does).
export function buildProviders(
  passwordAuthorize?: (email: string, password: string) => Promise<{ id: string; email: string } | null>
): NextAuthConfig["providers"] {
  const providers: NextAuthConfig["providers"] = [];

  if (process.env.AUTH_MICROSOFT_ENTRA_ID_ID) {
    providers.push(
      MicrosoftEntraID({
        clientId: process.env.AUTH_MICROSOFT_ENTRA_ID_ID,
        clientSecret: process.env.AUTH_MICROSOFT_ENTRA_ID_SECRET,
        issuer: process.env.AUTH_MICROSOFT_ENTRA_ID_ISSUER, // pins the tenant
      })
    );
  }

  if (process.env.AUTH_GOOGLE_ID && process.env.AUTH_GOOGLE_SECRET) {
    providers.push(
      Google({
        clientId: process.env.AUTH_GOOGLE_ID,
        clientSecret: process.env.AUTH_GOOGLE_SECRET,
      })
    );
  }

  if (process.env.AUTH_OIDC_ISSUER) {
    providers.push({
      id: "oidc",
      name: process.env.AUTH_OIDC_NAME ?? "SSO",
      type: "oidc",
      issuer: process.env.AUTH_OIDC_ISSUER,
      clientId: process.env.AUTH_OIDC_ID,
      clientSecret: process.env.AUTH_OIDC_SECRET,
    });
  }

  if (process.env.AUTH_PASSWORD_ENABLED !== "0") {
    providers.push(
      Credentials({
        id: "password",
        name: "Email and password",
        credentials: {
          email: { label: "Email", type: "email" },
          password: { label: "Password", type: "password" },
        },
        // Task 7 (pluggable auth, Spec B): real credential verification is supplied by the
        // caller as `passwordAuthorize` (see buildProviders' doc comment above) — this file
        // never imports src/lib/auth/password-login.ts or @/lib/db, so it stays edge-safe
        // regardless of who calls buildProviders(). src/middleware.ts calls buildProviders()
        // with no argument (this provider's authorize always returns null there — harmless,
        // middleware never receives a sign-in POST); src/auth.ts calls
        // buildProviders(authorizePassword) to wire the real behavior for the actual
        // /api/auth/callback/password handler.
        async authorize(credentials) {
          const email = credentials?.email;
          const password = credentials?.password;
          if (typeof email !== "string" || !email || typeof password !== "string" || !password) return null;
          if (!passwordAuthorize) return null;
          return passwordAuthorize(email, password);
        },
      })
    );
  }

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

  return providers;
}

// Server-safe helper for the /login page: reflects the SAME env gating as
// buildProviders() above, but WITHOUT instantiating the real provider
// factories (no MicrosoftEntraID/Google/Credentials imports touched here for
// the decision itself — just process.env reads), and deliberately EXCLUDES
// dev-bypass (that stays gated separately via devBypassEnabled/isDevBypassEnabled()
// so the login page's dev-only styling/copy stays distinct from real providers).
export function configuredProviders(): { id: string; name: string; kind: "oauth" | "password" }[] {
  const providers: { id: string; name: string; kind: "oauth" | "password" }[] = [];

  if (process.env.AUTH_MICROSOFT_ENTRA_ID_ID) {
    providers.push({ id: "microsoft-entra-id", name: "Microsoft", kind: "oauth" });
  }

  if (process.env.AUTH_GOOGLE_ID && process.env.AUTH_GOOGLE_SECRET) {
    providers.push({ id: "google", name: "Google", kind: "oauth" });
  }

  if (process.env.AUTH_OIDC_ISSUER) {
    providers.push({ id: "oidc", name: process.env.AUTH_OIDC_NAME ?? "SSO", kind: "oauth" });
  }

  if (process.env.AUTH_PASSWORD_ENABLED !== "0") {
    providers.push({ id: "password", name: "Email and password", kind: "password" });
  }

  return providers;
}

const providers = buildProviders();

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
