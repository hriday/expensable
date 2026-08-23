# Pluggable Authentication — Implementation Plan (Spec B)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a self-hosted operator authenticate via Microsoft Entra, Google, a generic OIDC provider, and/or built-in email+password, behind a deny-by-default access gate (domain-allow OR admin-invite), with one account per verified email.

**Architecture:** Auth.js v5, JWT strategy retained. Providers register only when their env is set. A shared access gate runs on every sign-in. Identities live in a new `AuthIdentity` table and resolve/link by verified email. Email+password adds `User.passwordHash` (argon2id) + an emailed set-password/reset token flow, rate-limited.

**Tech Stack:** Next.js 15 App Router, `next-auth` v5, Prisma/Postgres, `@node-rs/argon2`, existing `src/lib/rate-limit.ts` + `src/lib/email/smtp2go.ts`.

**Spec:** `docs/superpowers/specs/2026-08-22-pluggable-auth-design.md`

## Global Constraints

- JWT session strategy preserved (8h/15m, sameSite=lax httpOnly). `resolveSessionUser` disabled/deleted revocation stays intact and untouched.
- No new REQUIRED env; every new provider/flag is optional (Entra-only installs keep working unchanged).
- Dev-bypass Credentials stays dev-only (`AUTH_DEV_BYPASS=1 && NODE_ENV!=="production"`), id `"dev-bypass"`, distinct from the real `"password"` provider.
- Deny-by-default: OAuth requires `email_verified===true`, then admit iff domain ∈ `ALLOWED_EMAIL_DOMAINS` OR a `User` exists for the email. Password admits iff user+passwordHash+verify (+ not locked out).
- One `User` per verified email; `ADMIN_EMAILS` grants ADMIN on first provision. No public self-signup.
- Every task leaves `npm test`, `npm run test:db`, `npm run lint`, `npm run build` green. Run `test:db` with `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION` set to the user's consent string. Note the repo installs with `npm ci --legacy-peer-deps`.

---

## File Structure

- `prisma/schema.prisma` — MODIFY: add `AuthIdentity`, `PasswordSetToken`; add `User.passwordHash String?`; remove `User.entraOid`. Migrations.
- `src/lib/auth/access-gate.ts` — CREATE: `allowedEmailDomains()`, `isBootstrapAdmin(email)` (moved from users.ts), `isOAuthSignInAllowed({email, emailVerified})`.
- `src/lib/auth/provision.ts` — CREATE: `resolveOrProvisionUser({email, emailVerified, provider, subject, name})` (replaces `syncUserFromEntra`), using `AuthIdentity`.
- `src/lib/auth/passwords.ts` — CREATE: `hashPassword`, `verifyPassword`, `assertPasswordPolicy`.
- `src/lib/auth/password-token.ts` — CREATE: `issueSetPasswordToken(userId, kind)`, `consumeSetPasswordToken(rawToken)`.
- `src/auth.config.ts` — MODIFY: register Google + generic OIDC + `"password"` Credentials, all env-gated; keep dev-bypass.
- `src/auth.ts` — MODIFY: `signIn` callback (OAuth gate), `jwt` callback (resolveOrProvisionUser / password / dev-bypass).
- `src/lib/users.ts` — MODIFY: remove `syncUserFromEntra` + `isBootstrapAdmin` (moved); keep the file if other exports remain, else delete.
- `src/app/api/auth/set-password/route.ts`, `src/app/api/auth/forgot-password/route.ts` — CREATE.
- `src/app/set-password/page.tsx`, `src/app/forgot-password/page.tsx`, `src/app/login/…` — CREATE/MODIFY (adaptive login).
- `src/lib/admin-users.ts` — MODIFY: on invite, email a set-password link.
- `.env.example`, `.env.production.example`, `docs/auth.md` — MODIFY/CREATE.
- Tests: `tests/unit/access-gate.test.ts`, `tests/unit/passwords.test.ts`, `tests/db/provision-linking.test.ts`, `tests/db/password-token.test.ts`, `tests/db/password-login.test.ts`, `tests/unit/auth-providers.test.ts`.

---

## Phase 1 — Identity model + access gate (Entra keeps working through the new path)

### Task 1: Schema — `AuthIdentity`, `passwordHash`, drop `entraOid`

**Files:** Modify `prisma/schema.prisma`; new migration; grep+fix `entraOid` references.

- [ ] **Step 1:** In `schema.prisma`, add to `model User`: `passwordHash String?` and a back-relation `identities AuthIdentity[]`; **remove** the `entraOid String? @unique` line and its comment. Add:
```prisma
model AuthIdentity {
  id        String   @id @default(cuid())
  userId    String
  user      User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  provider  String   // "microsoft-entra-id" | "google" | "oidc" | "password"
  subject   String   // provider stable subject; for "password", the userId
  createdAt DateTime @default(now())
  @@unique([provider, subject])
  @@index([userId])
}
```
- [ ] **Step 2:** `grep -rn "entraOid" src/ tests/ prisma/` — list every reference. Expect: `src/lib/users.ts` (syncUserFromEntra), `src/lib/admin-users.ts` (createPreprovisionedUser sets none but tests may assert `entraOid: null`), and tests (`tests/db/admin-users.test.ts` uses `entraOid:` in mkUser fixtures). These get fixed in Steps 4/Task 3 — for THIS task, only the schema + migration + any test that CREATES a user with `entraOid` (change those fixtures to drop `entraOid` and instead create an `authIdentity` where identity is needed, or just drop the field since it was optional).
- [ ] **Step 3:** Create the migration by hand under `prisma/migrations/<timestamp>_auth_identity/migration.sql`: `CREATE TABLE "AuthIdentity" (...)` with the unique+index, `ALTER TABLE "User" ADD COLUMN "passwordHash" TEXT`, `ALTER TABLE "User" DROP COLUMN "entraOid"`. Mirror the partial-index/DDL style of existing migrations. Also add the same DDL to `tests/db/setup.ts` if it hand-creates indexes (check how it builds the test schema — it uses `prisma db push`, which will pick up the schema change automatically; only add raw SQL there if a partial index is involved — none here).
- [ ] **Step 4:** Update the `mkUser` helper in `tests/db/admin-users.test.ts` (and any other test creating users with `entraOid`) to drop `entraOid`. Where a test needs a linked identity, create an `AuthIdentity` row instead.
- [ ] **Step 5:** `export PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="<consent>"; npm run test:db` green; `npm run build` green (Prisma client regenerates — run `npx prisma generate`). Commit: `git add -A && git commit -m "feat: AuthIdentity table + passwordHash; drop entraOid"`.

### Task 2: Access gate

**Files:** Create `src/lib/auth/access-gate.ts`; Test `tests/unit/access-gate.test.ts`.

**Interfaces:**
- Produces: `allowedEmailDomains(): string[]`; `isBootstrapAdmin(email: string): boolean`; `isOAuthSignInAllowed(input: { email: string; emailVerified: boolean }): Promise<boolean>`.

- [ ] **Step 1: failing test** `tests/unit/access-gate.test.ts` (mock `@/lib/db` `user.findUnique`): with `ALLOWED_EMAIL_DOMAINS="acme.com"`, `{email:"x@acme.com",emailVerified:true}`→true; `emailVerified:false`→false; `{email:"x@other.com",emailVerified:true}` with no existing user→false; same with an existing user (mock returns a row)→true; `isBootstrapAdmin` reads `ADMIN_EMAILS`.
- [ ] **Step 2:** Run → FAIL (module missing).
- [ ] **Step 3:** Implement:
```ts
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
```
- [ ] **Step 4:** Run → PASS. `npm test` green.
- [ ] **Step 5:** Commit.

### Task 3: `resolveOrProvisionUser` + wire the callbacks (Entra end-to-end via the new path)

**Files:** Create `src/lib/auth/provision.ts`; Modify `src/auth.ts`, `src/lib/users.ts`; Test `tests/db/provision-linking.test.ts`.

**Interfaces:**
- Consumes: `isBootstrapAdmin` (Task 2), `AuthIdentity` (Task 1).
- Produces: `resolveOrProvisionUser(input: { email: string; emailVerified: boolean; provider: string; subject: string; name: string }): Promise<User>`.

- [ ] **Step 1: failing test** `tests/db/provision-linking.test.ts`: (a) first Entra sign-in for a new domain-allowed email → creates a User + one AuthIdentity(provider="microsoft-entra-id"); (b) a second call with the SAME email but provider="google" (verified) → SAME User, a second AuthIdentity, one role; (c) a pre-provisioned (createPreprovisionedUser) email's first sign-in → links (no new user); (d) `ADMIN_EMAILS` email → role ADMIN.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement `provision.ts`:
```ts
import { Prisma, Role, User } from "@prisma/client";
import { db } from "@/lib/db";
import { isBootstrapAdmin } from "@/lib/auth/access-gate";

export async function resolveOrProvisionUser(input: { email: string; emailVerified: boolean; provider: string; subject: string; name: string }): Promise<User> {
  const email = input.email.trim().toLowerCase();
  // 1) known identity
  const ident = await db.authIdentity.findUnique({ where: { provider_subject: { provider: input.provider, subject: input.subject } }, include: { user: true } });
  if (ident) {
    if (ident.user.email !== email || ident.user.displayName !== input.name)
      return db.user.update({ where: { id: ident.userId }, data: { email, displayName: input.name } });
    return ident.user;
  }
  // 2) known user by email → link
  const byEmail = await db.user.findUnique({ where: { email } });
  if (byEmail) {
    await db.authIdentity.create({ data: { userId: byEmail.id, provider: input.provider, subject: input.subject } });
    return db.user.update({ where: { id: byEmail.id }, data: { displayName: input.name } });
  }
  // 3) provision (the access gate already guaranteed domain-allow + verified)
  try {
    return await db.user.create({
      data: {
        email, displayName: input.name,
        role: isBootstrapAdmin(email) ? Role.ADMIN : Role.EMPLOYEE,
        identities: { create: { provider: input.provider, subject: input.subject } },
      },
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const winner = await db.user.findUnique({ where: { email } });
      if (winner) { await db.authIdentity.upsert({ where: { provider_subject: { provider: input.provider, subject: input.subject } }, create: { userId: winner.id, provider: input.provider, subject: input.subject }, update: {} }); return winner; }
    }
    throw e;
  }
}
```
- [ ] **Step 4:** In `src/auth.ts`, add a `signIn` callback and update `jwt`:
  - `signIn({ account, profile })`: for an OAuth provider (account.type === "oidc" || "oauth"), compute `email`/`emailVerified` from `profile` (Entra: `profile.email ?? profile.preferred_username`, verified true; Google: `profile.email`, `profile.email_verified`; generic OIDC: `profile.email`, `profile.email_verified`) and `return isOAuthSignInAllowed({ email, emailVerified })`. For `credentials` (password/dev-bypass) return `true` (authorize already gated).
  - `jwt`: on `trigger==="signIn"` with an OAuth account/profile → `const u = await resolveOrProvisionUser({ email, emailVerified, provider: account.provider, subject: String(profile.sub ?? profile.oid), name })`; set `token.userId=u.id; token.role=u.role`. Keep the dev-bypass branch. (Password branch handled in Task 7.)
  - Remove the old `syncUserFromEntra` import; delete `syncUserFromEntra` + `isBootstrapAdmin` from `src/lib/users.ts` (now in access-gate.ts).
- [ ] **Step 5:** Run → PASS; full suite green. Commit: `feat: resolveOrProvisionUser + OAuth access gate wired`.

---

## Phase 2 — Google + generic OIDC providers

### Task 4: Register Google + generic OIDC (env-gated), gate applies to all OAuth

**Files:** Modify `src/auth.config.ts`; Test `tests/unit/auth-providers.test.ts`.

- [ ] **Step 1: failing test** `tests/unit/auth-providers.test.ts`: with only `AUTH_MICROSOFT_ENTRA_ID_ID` set → provider ids include `microsoft-entra-id`, not `google`/`oidc`; with `AUTH_GOOGLE_ID`+`_SECRET` set → includes `google`; with `AUTH_OIDC_ISSUER`+`_ID`+`_SECRET` → includes a provider with id `oidc`; with `AUTH_PASSWORD_ENABLED` unset (default) → includes `password`; `AUTH_PASSWORD_ENABLED=0` → excludes `password`. (Export a `buildProviders()` from auth.config so it's testable without NextAuth.)
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Refactor `auth.config.ts` to `buildProviders()`: push `MicrosoftEntraID` only if `AUTH_MICROSOFT_ENTRA_ID_ID`; push `Google({ clientId: AUTH_GOOGLE_ID, clientSecret: AUTH_GOOGLE_SECRET })` if set; push a generic OIDC provider `{ id: "oidc", name: process.env.AUTH_OIDC_NAME ?? "SSO", type: "oidc", issuer: AUTH_OIDC_ISSUER, clientId: AUTH_OIDC_ID, clientSecret: AUTH_OIDC_SECRET }` if `AUTH_OIDC_ISSUER` set; push the `"password"` Credentials provider (Task 7 fills `authorize`; for now a stub that returns null is fine to make the id present) unless `AUTH_PASSWORD_ENABLED === "0"`; keep the dev-bypass push. The `signIn`/`jwt` gate (Task 3) already treats all OAuth providers uniformly, so no per-provider gate code is needed.
- [ ] **Step 4:** Run → PASS; `npm run build` green. Commit: `feat: env-gated Google + generic OIDC providers`.

---

## Phase 3 — Email + password

### Task 5: Password hashing + policy

**Files:** Create `src/lib/auth/passwords.ts` (add dep `@node-rs/argon2` via `npm i @node-rs/argon2 --legacy-peer-deps`); Test `tests/unit/passwords.test.ts`.

**Interfaces:** `hashPassword(pw: string): Promise<string>`; `verifyPassword(hash: string, pw: string): Promise<boolean>`; `assertPasswordPolicy(pw: string): void` (throws on `<12` chars).

- [ ] **Step 1: failing test:** hash then verify true for the right pw, false for wrong; `assertPasswordPolicy("short")` throws `/12/`; a 12+ char passes.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement with `import { hash, verify } from "@node-rs/argon2"` (argon2id default). `assertPasswordPolicy`: `if (pw.length < 12) throw new Error("password must be at least 12 characters")`.
- [ ] **Step 4:** Run → PASS; `npm run build` (native/prebuilt resolves). Commit.

### Task 6: Set-password/reset token model

**Files:** Modify `schema.prisma` (add `PasswordSetToken`) + migration; Create `src/lib/auth/password-token.ts`; Test `tests/db/password-token.test.ts`.

**Interfaces:** `issueSetPasswordToken(userId: string, ttlMinutes: number): Promise<string>` (returns the RAW token; stores only its sha256); `consumeSetPasswordToken(rawToken: string): Promise<{ userId: string } | null>` (valid+unexpired+unused → marks used + returns userId; else null).

- [ ] **Step 1:** Add `model PasswordSetToken { id String @id @default(cuid()); userId String; tokenHash String @unique; expiresAt DateTime; usedAt DateTime?; createdAt DateTime @default(now()); @@index([userId]) }` + migration.
- [ ] **Step 2: failing tests** `tests/db/password-token.test.ts`: issue → consume returns the userId once; a second consume of the same token → null (used); an expired token → null; a garbage token → null.
- [ ] **Step 3:** Implement using `crypto.randomBytes(32).toString("base64url")` for the raw token and `crypto.createHash("sha256").update(raw).digest("hex")` for `tokenHash`; `consume` looks up by hash, checks `usedAt==null && expiresAt>now`, sets `usedAt` in a transaction, returns `{userId}`.
- [ ] **Step 4:** Run → PASS. Commit: `feat: password set/reset token model`.

### Task 7: Password Credentials provider (authorize + lockout)

**Files:** Modify `src/auth.config.ts` (fill the `"password"` authorize), `src/auth.ts` (jwt password branch); Test `tests/db/password-login.test.ts`.

- [ ] **Step 1: failing tests** `tests/db/password-login.test.ts`: a user with a passwordHash + correct pw → authorize returns `{id,email}`; wrong pw → null; a user with no passwordHash → null; after N (e.g. 10) failures within the window (drive `checkRateLimit`) → locked out (null even with the right pw). (You can call the exported `authorizePassword(email,pw)` directly rather than through NextAuth.)
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Export `authorizePassword(email, password)` from a small module (e.g. `src/lib/auth/password-login.ts`) so both the provider and tests use it: normalize email; `checkRateLimit("pwlogin:"+email, 10, 900)` — if not allowed, return null (lockout); load the user + `passwordHash`; if none → null; `verifyPassword(hash, password)` → on false, null; on true, return `{ id, email }`. Wire the `"password"` Credentials `authorize` to call it and the `jwt` callback to set `token.userId/role` from the returned user id (resolve role via `db.user`), and ensure the `password` `AuthIdentity` exists (create on first successful login).
- [ ] **Step 4:** Run → PASS; suite green. Commit: `feat: email+password login with lockout`.

### Task 8: Set-password + reset flow, invite email, first-admin bootstrap

**Files:** Create `src/app/api/auth/set-password/route.ts`, `src/app/api/auth/forgot-password/route.ts`, `src/app/set-password/page.tsx`, `src/app/forgot-password/page.tsx`; Modify `src/lib/admin-users.ts` (invite emails a link); Test `tests/db/set-password-flow.test.ts`.

- [ ] **Step 1: failing tests:** POST `/api/auth/set-password` with a valid token + a 12+ pw → sets `passwordHash`, marks token used, creates the `password` AuthIdentity; with an invalid/used token → 400; policy violation → 400. `/api/auth/forgot-password` for a known email → issues a token + calls `sendEmail` (spy) with a link; for an unknown email → still 200, no email (enumeration-safe). First-admin bootstrap: POST `/api/auth/set-password` with NO token but `{email}` where email ∈ `ADMIN_EMAILS` AND that user has no `passwordHash` AND no outstanding token → allowed; the same for a non-`ADMIN_EMAILS` email or a user who already has a password → 400.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement the two routes (origin-check + `mutationError` conventions where they mutate; these are unauthenticated flows so NO `requireRoleOr403`, but DO keep the M9 origin check and rate-limit the forgot-password + set-password endpoints via `checkRateLimit`). set-password: if a `token` is present → `consumeSetPasswordToken`; else the bootstrap branch (verify email ∈ ADMIN_EMAILS via `isBootstrapAdmin`, user exists with no passwordHash, no unused token) → allow. Then `assertPasswordPolicy` + `hashPassword` + update user + create the `password` AuthIdentity (idempotent). forgot-password: look up user; if found, `issueSetPasswordToken(user.id, 60)` and `sendEmail({to, subject:"Reset your Expensable password", html/text: link to /set-password?token=…})`; always return 200. In `src/lib/admin-users.ts createPreprovisionedUser`, after creating the user, `issueSetPasswordToken(user.id, 60*24)` and email the set-password link (only if SMTP configured — `sendEmail` already no-ops/skips when `SMTP2GO_API_KEY` unset, so it's safe). Build the two pages (client forms posting to the routes; show success/error).
- [ ] **Step 4:** Run → PASS; suite + build green. Commit: `feat: set-password/reset flow + invite email + first-admin bootstrap`.

---

## Phase 4 — Login page + docs

### Task 9: Adaptive login page

**Files:** Modify the existing `/login` page/component; Test: build + a small render-free check that the provider list drives the buttons (or rely on build if no jsdom infra — state it).

- [ ] **Step 1:** The login page reads the configured providers (expose a server helper `configuredProviders()` from auth.config: returns `[{id,name,kind:"oauth"|"password"}]`). Render one button per OAuth provider ("Continue with <name>", `signIn(id)`); if `password` present, render the email+password form (posts through `signIn("password", {email,password})`) + a "Forgot password?" link to `/forgot-password`; dev-bypass control only in dev; surface `?error=AccessDenied`/`CredentialsSignin` messages.
- [ ] **Step 2:** `npm run build` green; manually confirm the page renders with (a) Entra-only, (b) password-only, (c) all providers. Commit: `feat: adaptive login page`.

### Task 10: Env docs

**Files:** Modify `.env.example`, `.env.production.example`; Create `docs/auth.md`.

- [ ] **Step 1:** Document every new env (`AUTH_GOOGLE_ID/_SECRET`, `AUTH_OIDC_ISSUER/_ID/_SECRET/_NAME`, `AUTH_PASSWORD_ENABLED`, `ALLOWED_EMAIL_DOMAINS`, `ADMIN_EMAILS`), the access-gate behavior (domain OR invite; email_verified), the first-admin bootstrap, and provider-setup pointers. Generic examples only (the no-client-data guard scans docs). Commit: `docs: authentication setup`.

---

## Self-Review notes (author)

- **Spec coverage:** providers env-gated (T4, T9); access gate deny-by-default + email_verified (T2, T3); link-by-verified-email + AuthIdentity + drop entraOid (T1, T3); argon2id + set/reset tokens + invite + first-admin bootstrap + lockout (T5–T8); adaptive login (T9); security tests incl. the unverified-link rejection (T2/T3 tests); disabled-flag revocation untouched. ✅
- **entraOid removal** touches `users.ts`, `admin-users.ts`, and `tests/db/admin-users.test.ts` fixtures — Task 1 Step 2/4 + Task 3 handle them. ✅
- **Type consistency:** `resolveOrProvisionUser`/`isOAuthSignInAllowed`/`authorizePassword`/`issueSetPasswordToken`/`consumeSetPasswordToken` signatures are referenced identically across tasks. ✅
- **Ambiguity closed:** OAuth email_verified required for BOTH provision and link (no invite-path waiver); password proves control via token/bootstrap, not email_verified.
