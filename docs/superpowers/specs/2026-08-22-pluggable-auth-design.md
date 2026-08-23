# Pluggable Authentication — Design (Spec B)

**Status:** Design (brainstorming output) — awaiting review before `writing-plans`.

**Repo:** `expensable` (the open-source line). This is workstream **B** of the OSS program
(A config-provisioning shipped; C deploy, D polish, E accounting-exports follow).

## Goal

Let a self-hosted operator authenticate users through whichever identity provider they run —
**Microsoft Entra, Google, a generic OIDC provider (Okta/Auth0/Keycloak/…), and/or built-in
email+password** — while keeping tight control over **who is allowed in** (Entra's implicit
tenant boundary disappears once Google/OIDC/password exist).

## Architecture

Auth.js (NextAuth v5) with the **JWT session strategy retained** (no full DB session adapter).
Providers register only when their env is set; the login page renders the configured set. A
single **access gate** runs on every sign-in (the `signIn` callback for OAuth, inside
`authorize` for password) enforcing **domain-allow OR admin-invite**, gated on
`email_verified`. Identities are recorded in a new **`AuthIdentity`** table and resolved/linked
by **verified email**, so one person = one `User` regardless of provider. Email+password adds a
nullable `User.passwordHash` (argon2id) plus an invite / set-password / reset flow over the
existing SMTP2Go sender, rate-limited by the Plan-23 limiter.

## Tech stack

Next.js 15 App Router, Auth.js v5 (`next-auth`), Prisma/Postgres, `@node-rs/argon2` (prebuilt
argon2id — no native compile), existing `src/lib/rate-limit.ts` (Redis) and `src/lib/email/*`.

## Global Constraints

- **JWT session strategy preserved** (8h maxAge / 15m updateAge; sameSite=lax httpOnly cookie —
  all from Plan 23). The disabled/deleted-user revocation in `resolveSessionUser` stays intact.
- **No new REQUIRED env** for existing Entra deployments; all new providers/flags are optional.
- **The dev-bypass Credentials provider stays dev-only** (`AUTH_DEV_BYPASS=1 && NODE_ENV!==production`)
  and is a **distinct provider id** from the real password provider — never conflated.
- **Access is deny-by-default:** a sign-in is allowed only via the domain-allow or invite paths
  below; everything else is rejected. Auto-provisioning requires `email_verified === true`.
- No public self-signup. No SCIM/MFA/passkeys (future).

---

## 1. Providers (env-driven registration)

`src/auth.config.ts` builds the provider list conditionally:
- **Microsoft Entra** — if `AUTH_MICROSOFT_ENTRA_ID_ID`/`_SECRET`/`_ISSUER` set (unchanged).
- **Google** — if `AUTH_GOOGLE_ID`/`AUTH_GOOGLE_SECRET` set. Auth.js `Google` provider.
- **Generic OIDC** — if `AUTH_OIDC_ISSUER`/`AUTH_OIDC_ID`/`AUTH_OIDC_SECRET` set. Auth.js generic
  OIDC provider with the pinned `issuer`; label from `AUTH_OIDC_NAME` (default "SSO").
- **Email/password** — the real `Credentials` provider, id `"password"`, registered if
  `AUTH_PASSWORD_ENABLED=1` (default **on**; set `0` to hide it for SSO-only installs).
- **Dev-bypass** — unchanged, id `"dev-bypass"`, dev-only.

The login page (§5) reflects exactly this set.

## 2. Access gate (domain OR invite) — the security core

The gate is provider-kind-specific — OAuth and password prove "who you are" differently, so they
have different admission rules. The unifying rule: **an account is only ever created/linked to an
email whose control has been proven** (OAuth `email_verified`, or an emailed set-password token, or
an operator-authorized `ADMIN_EMAILS` bootstrap).

**OAuth sign-in** (Microsoft/Google/OIDC) — `isOAuthSignInAllowed({ email, emailVerified })`:
1. Normalize `email` to lowercase. If absent → reject.
2. **Require `emailVerified === true`.** If the provider does not assert the email is verified →
   **reject** (this is what blocks an attacker's unverified-email OAuth account from linking to, or
   provisioning as, a known address). This holds for BOTH provisioning and cross-provider linking.
3. Then admit iff **either** the email's domain ∈ `ALLOWED_EMAIL_DOMAINS` (comma-separated env,
   lowercased) — the **domain path**, which auto-provisions — **or** a `User` row already exists for
   that email — the **invite/known path**, which links. Otherwise → **reject**
   (redirect `/login?error=AccessDenied`).

**Password sign-in** (`authorize`): admit iff a `User` exists for the email, has a `passwordHash`,
and the password verifies (§4) and the account isn't locked out (§4). There is no `email_verified`
step — the account only *has* a password because control of the inbox was already proven when it was
set (emailed token) or because it's an `ADMIN_EMAILS` bootstrap admin. Unknown email, or a user with
no `passwordHash`, → reject with a generic "invalid email or password".

`syncUserFromEntra` is generalized to `resolveOrProvisionUser({ email, emailVerified, provider,
subject, name })`:
- find `AuthIdentity` by `(provider, subject)` → its `User`; else
- find `User` by email → **link** (create the `AuthIdentity`); else
- if the domain path allowed auto-provision → **create** `User` (role `EMPLOYEE`, or `ADMIN` if
  email ∈ `ADMIN_EMAILS`) + the `AuthIdentity`.
- Never creates a user the access gate rejected.

`ADMIN_EMAILS` continues to grant `ADMIN` on first provision/first sign-in.

## 3. Account model & linking

New table:
```prisma
model AuthIdentity {
  id        String   @id @default(cuid())
  userId    String
  user      User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  provider  String   // "microsoft-entra-id" | "google" | "oidc" | "password"
  subject   String   // provider's stable subject (oid/sub); for "password", the userId
  createdAt DateTime @default(now())
  @@unique([provider, subject])
  @@index([userId])
}
```
- `User.passwordHash String?` added (nullable — SSO-only users have none).
- **`User.entraOid` is removed** — its role is subsumed by `AuthIdentity(provider:"microsoft-entra-id")`.
  (The OSS DB is fresh, so no backfill; the migration drops the column and updates the two call
  sites — `resolveOrProvisionUser` and `createPreprovisionedUser`, which simply stops setting it.)
- Linking is **by verified email**: a second OAuth provider for an already-known email attaches a
  new `AuthIdentity` to the same `User`; role/identity stay single. **Guard: an OAuth link/provision
  happens only when that provider asserted `email_verified` (§2)** — there is no un-verified linking
  path. The `password` `AuthIdentity` is created only through the set-password token flow (§4), which
  itself proves inbox control.

## 4. Email + password

- **Hashing:** `@node-rs/argon2` (argon2id, library defaults). Verify in the `password` provider's
  `authorize`; on success return the user, on failure return null.
- **Provisioning (no public signup):** an admin invites a user (existing `createPreprovisionedUser`
  by email) → the app emails a **signed set-password link**. Link token model:
  ```prisma
  model PasswordSetToken {
    id        String   @id @default(cuid())
    userId    String
    tokenHash String   @unique   // sha-256 of the random token; raw token only in the email link
    expiresAt DateTime            // e.g. 24h for invite, 1h for reset
    usedAt    DateTime?
    createdAt DateTime @default(now())
  }
  ```
  The link (`/auth/set-password?token=…`) validates by `tokenHash`, checks unexpired + unused,
  lets the user set a password (min 12 chars), writes `passwordHash`, marks `usedAt`, creates the
  `password` `AuthIdentity`. Same model powers **password reset** ("forgot password" → email a
  fresh token; only sends if the email maps to a user, but the response is identical either way to
  avoid enumeration).
- **First-admin bootstrap without email:** on a fresh install with no IdP and SMTP not yet
  configured, an `ADMIN_EMAILS` address that has **no `passwordHash` and no `PasswordSetToken`**
  may set a password directly via `/auth/set-password` **without a token** — allowed ONLY for
  `ADMIN_EMAILS` members with no existing password (operator-pre-authorized). Once set, the normal
  flow applies. (If SMTP is configured, the emailed-link flow works for the first admin too.)
- **Lockout:** `checkRateLimit` (Plan-23 `rate-limit.ts`) on the `password` authorize, keyed by
  `email` (and IP where available): e.g. 10 failures / 15 min → reject with a generic message.
  Fail-open on Redis outage (existing limiter behavior).
- **Password login still proves email control** for invited rows: the user only has a password
  because they used the emailed set-password link (which proves inbox control), or they are an
  `ADMIN_EMAILS` bootstrap admin.

## 5. Login page

`/login` renders:
- One button per configured OAuth provider ("Continue with Microsoft/Google/<AUTH_OIDC_NAME>").
- If `AUTH_PASSWORD_ENABLED`: an email+password form + a "Forgot password?" link.
- The dev-bypass control only in dev.
- Error surfaces for `AccessDenied` (not allowed), bad credentials (generic), and lockout.
A fresh install with only email/password shows just the form; an Entra-only install looks like today.

## 6. Security

- Deny-by-default gate; `email_verified` required for domain-auto-provision and cross-provider
  linking (blocks unverified-email account takeover).
- argon2id hashing; set/reset tokens are single-use, hashed-at-rest, time-limited; reset response
  is enumeration-safe.
- Login rate-limited/locked out.
- Generic OIDC pins `issuer`.
- The Plan-23 disabled-flag revocation, JWT bounds, and CSRF origin check all remain in force.
- The dev-bypass cannot authenticate a real password account (distinct provider id; dev-only).

## 7. Testing

- **Access gate:** domain-allow (verified) provisions; invite path allows a pre-provisioned email
  via a **verified** OAuth sign-in; unknown non-domain email rejected; **unverified-email rejected in
  BOTH the domain path AND when it matches an existing user's email** (no unverified linking/takeover);
  `ADMIN_EMAILS` → ADMIN on provision.
- **Linking:** same *verified* email via two providers → one `User`, two `AuthIdentity` rows, one role;
  an unverified second-provider email matching a known user does NOT link.
- **Password:** hash/verify round-trip; set-password token lifecycle (valid/expired/used/wrong);
  reset is enumeration-safe; lockout after N failures; first-admin token-less bootstrap works only
  for a no-password `ADMIN_EMAILS` address and not for anyone else.
- **Session revocation** (Plan 23) still holds for a disabled user across every provider.
- Build with each provider set unconfigured/configured (login page adapts; no crash when creds absent).

## 8. Out of scope

SCIM/directory sync; MFA/passkeys/WebAuthn; per-provider→role mapping or group-based roles;
social providers beyond Google (GitHub etc. are trivial follow-ons via the same gate); migrating
an existing Entra deployment's `entraOid` data (the OSS repo starts fresh).

## Open decisions (resolved in brainstorming)

1. Access gate = **domain OR invite** (`ALLOWED_EMAIL_DOMAINS` + existing-user path). ✅
2. First admin = **`ADMIN_EMAILS`** (grants ADMIN on first sign-in; token-less password bootstrap
   for the no-SMTP case). ✅
3. Account linking = **by verified email** (one User across providers). ✅
4. Hashing = **argon2id** (`@node-rs/argon2`, prebuilt). Password auth **on by default**, gated by
   `AUTH_PASSWORD_ENABLED`. Identities in a new **`AuthIdentity`** table; **`entraOid` removed**.
