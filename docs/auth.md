# Authentication setup

This app is pluggable on sign-in method: Microsoft Entra ID, Google,
any generic OIDC provider, and/or email+password can each be turned on
independently by setting env vars. The login page only ever renders
the providers you've actually configured — there is no way to sign
in via a provider whose env vars are unset. For the base `.env` file
itself see [configuration.md](./configuration.md) and the
[deploy runbook](./deploy/runbook.md); this page covers the auth-
specific vars and the access rules that apply once someone reaches
the login page.

There is **no public self-signup**. Every account is either
provisioned by an admin (invite) or auto-provisioned on first OAuth
sign-in from an allowed email domain — see [Access gate](#access-gate-deny-by-default)
below.

## 1. Providers

### Microsoft Entra ID (Azure AD)

```
AUTH_MICROSOFT_ENTRA_ID_ID=
AUTH_MICROSOFT_ENTRA_ID_SECRET=
AUTH_MICROSOFT_ENTRA_ID_ISSUER=https://login.microsoftonline.com/<TENANT_ID>/v2.0
```

Set once `AUTH_MICROSOFT_ENTRA_ID_ID` is present. Register an app in
your tenant's Azure portal to get the client id/secret and tenant id
— see [docs/deploy/setup-azure.md](./deploy/setup-azure.md) for the
full walkthrough. The issuer URL pins sign-in to a single tenant.

### Google

```
AUTH_GOOGLE_ID=
AUTH_GOOGLE_SECRET=
```

Both must be set for the "Continue with Google" button to appear.
Create an OAuth client (type "Web application") in the
[Google Cloud Console](https://console.cloud.google.com/apis/credentials)
and add `https://<your-domain>/api/auth/callback/google` as an
authorized redirect URI.

### Generic OIDC (Okta, Auth0, Keycloak, or any standards-compliant IdP)

```
AUTH_OIDC_ISSUER=
AUTH_OIDC_ID=
AUTH_OIDC_SECRET=
AUTH_OIDC_NAME=
```

`AUTH_OIDC_ISSUER` alone turns the provider on; `AUTH_OIDC_ID` and
`AUTH_OIDC_SECRET` are its client credentials. `AUTH_OIDC_NAME` sets
the button label shown on the login page (e.g. "Okta", "Company
SSO") and defaults to `"SSO"` when unset. Register a standard OIDC
web application in your IdP's admin console and point its redirect
URI at `https://<your-domain>/api/auth/callback/oidc`.

### Email + password

```
AUTH_PASSWORD_ENABLED=
```

On by default — unset or any value other than the literal `0` leaves
it enabled. Set `AUTH_PASSWORD_ENABLED=0` to hide the password form
entirely for SSO-only deployments. See [Email + password](#3-email--password)
below for how accounts actually get a password (there's no signup
form).

At least one provider must be configured or nobody can sign in.

## 2. Access gate (deny-by-default): domain OR invite

Every OAuth sign-in (Entra, Google, OIDC) is evaluated against a
deny-by-default gate before an account is created or linked. A
sign-in is admitted only if **both**:

1. The provider asserts the email as verified
   (`email_verified === true`, or — for Entra, which doesn't emit
   that claim — a successfully-authenticated tenant account, which is
   treated as verified). **An unverified email is never provisioned
   and never linked to an existing account**, on any provider.
2. **Either**:
   - the email's domain is in `ALLOWED_EMAIL_DOMAINS` (comma-separated,
     case-insensitive) — the account is **auto-provisioned** on first
     sign-in, **or**
   - a user already exists for that exact email — the **invite/known
     path**: an admin created the account ahead of time via
     **Admin → Users** (see below), and this OAuth sign-in just
     attaches to it.

Anything else — unverified email, no domain match, and no existing
user — is rejected and redirected to `/login?error=AccessDenied`.
There is no fallback and no way around this from the login page
itself; a rejected sign-in needs either a domain added to
`ALLOWED_EMAIL_DOMAINS` or an admin invite.

```
ALLOWED_EMAIL_DOMAINS=
```

Comma-separated, lowercased on read. Leave empty/unset to disable
domain auto-provisioning entirely and require every account to be
created ahead of time (fully invite-only).

### Account linking by verified email

One person = one account, even across providers. If a second
provider authenticates with the *same verified email* as an existing
user, that sign-in attaches to the existing account (a new sign-in
method for the same person) rather than creating a duplicate user.
As above, this only happens when the incoming email is verified —
an unverified email from a second provider is refused, not silently
linked.

## 3. Email + password

There is no password signup form. A password is set only two ways:

- **Invite / reset link (email).** An admin creates a user via
  **Admin → Users** (or a user clicks "Forgot password?" on the login
  page), which emails a single-use, time-limited link to
  `/set-password?token=...`. Requires SMTP to be configured
  (`SMTP2GO_API_KEY`) — see
  [docs/deploy/setup-smtp2go.md](./deploy/setup-smtp2go.md). Without
  SMTP configured, invite/reset emails silently no-op (logged, not
  sent) — use the bootstrap path below to get the very first admin
  in.
- **First-admin bootstrap (no SMTP yet).** See [First-admin bootstrap](#4-first-admin-bootstrap-no-smtp-yet)
  below.

Password policy: minimum 12 characters, hashed at rest with
argon2id. Login is rate-limited per account: repeated **failed**
attempts lock the account out for a window (successful sign-ins never
count toward the limit, so a legitimate user re-entering a correct
password can't lock themselves out). Use "Forgot password?" on the
login page to get a new reset link.

## 4. First-admin bootstrap (no SMTP yet)

Standing up a brand-new instance before SMTP is wired up would
otherwise be a chicken-and-egg problem: nobody can be invited by
email because there's no admin yet to send the invite. The bootstrap
closes that gap:

Visit `/set-password` directly (no token in the URL) and enter an
email plus a new password. This is accepted **only** when all of the
following hold:

- the email is listed in `ADMIN_EMAILS`,
- a user row already exists for that email (created by the seed, or
  by an OAuth sign-in that matched the access gate) with **no
  password set yet**, and
- there's no outstanding (unused, unexpired) invite/reset token for
  that user already.

Once any of those conditions no longer holds — most commonly, once
the account has a password — the bootstrap path is closed, and the
normal emailed-link flow (invite or "Forgot password?") is the only
way to set a new one.

```
ADMIN_EMAILS=admin@example.com
```

Comma-separated, case-insensitive. Grants the `ADMIN` role
automatically when an address in this list is **first provisioned**
(its account is created), **and** is what makes an address eligible
for the bootstrap above. Set this before first boot to the addresses
that should start as admins. Note: adding an address that already has
an account does not retroactively promote it — role is assigned only
at account creation.

## 5. Quick recipes

**(a) Entra-only (today's default)**

```
AUTH_MICROSOFT_ENTRA_ID_ID=
AUTH_MICROSOFT_ENTRA_ID_SECRET=
AUTH_MICROSOFT_ENTRA_ID_ISSUER=https://login.microsoftonline.com/<TENANT_ID>/v2.0
ADMIN_EMAILS=admin@acme.com
```

Every employee in the tenant can sign in (a successfully-authenticated
tenant account is treated as verified); the addresses in
`ADMIN_EMAILS` land as admin. No `ALLOWED_EMAIL_DOMAINS` needed since
Entra sign-in is already scoped to the tenant.

**(b) Google + domain allowlist**

```
AUTH_GOOGLE_ID=
AUTH_GOOGLE_SECRET=
ALLOWED_EMAIL_DOMAINS=acme.com
ADMIN_EMAILS=admin@acme.com
```

Anyone signing in with a verified `@acme.com` Google account is
auto-provisioned; everyone else is rejected.

**(c) Email/password-only self-hosted install, with a first admin**

```
AUTH_PASSWORD_ENABLED=1
ADMIN_EMAILS=admin@example.com
```

No OAuth provider at all — the login page shows only the
email+password form. Seed (or otherwise create) a `User` row for
`admin@example.com` with no password set, then visit `/set-password`
and use the bootstrap path above to set its password. Configure SMTP
(`SMTP2GO_API_KEY`) afterwards so subsequent invites and password
resets can go out by email — see
[docs/deploy/setup-smtp2go.md](./deploy/setup-smtp2go.md).

## See also

- [docs/configuration.md](./configuration.md) — provisioning
  categories/entities/departments once an admin can log in.
- [docs/deploy/runbook.md](./deploy/runbook.md) — server setup,
  `.env`, and the full deploy checklist.
- [docs/deploy/setup-azure.md](./deploy/setup-azure.md) — step-by-step
  Entra ID app registration.
- [docs/deploy/setup-smtp2go.md](./deploy/setup-smtp2go.md) — SMTP
  setup for invite/reset emails.
