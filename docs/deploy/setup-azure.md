# Setup: Microsoft Entra ID (Azure) app registration

This registers the app with your organization's Microsoft Entra ID (Azure
AD) tenant so employees sign in with their corporate Microsoft credentials.
Entra is one of several pluggable sign-in providers (alongside Google, a
generic OIDC provider, and email+password) — see
[../auth.md](../auth.md) for the full provider matrix if you want a
different one instead of or alongside Entra. For the rest of the deploy —
server prep, `.env`, bringing the stack up — see the [runbook](./runbook.md).

> This registration also carries the Graph credentials the mailbox
> poller uses (app-only client-credentials, reusing
> `AUTH_MICROSOFT_ENTRA_ID_ID`/`_SECRET` above) — the additional Graph
> **Application** permission and mailbox-scoping policy it needs are
> covered separately in [setup-email-in.md](./setup-email-in.md), not
> here. If you're standing up a sandbox alongside production, each
> environment needs its **own** app registration (own redirect URI, own
> secret, own permission grant, own Application Access Policy) — never
> share one registration between environments; see the runbook's
> "Sandbox + production" section.

## Steps

1. Sign in to [portal.azure.com](https://portal.azure.com) with an account
   that can create app registrations in your tenant.
2. Go to **Microsoft Entra ID** → **App registrations** → **New
   registration**.
3. Name it (e.g. "Expense App — Production").
4. Under **Supported account types**, choose **Accounts in this
   organizational directory only (Single tenant)**. The app only ever
   expects users from your own tenant — do not choose a multi-tenant
   option.
5. Under **Redirect URI**, select platform **Web** and enter:

   ```
   https://<domain>/api/auth/callback/microsoft-entra-id
   ```

   Replace `<domain>` with your app's public domain (the same value as
   `APP_URL` in `.env`, without the scheme). The path segment
   `microsoft-entra-id` is the exact provider id the app uses — it must
   match verbatim (confirmed against `src/auth.config.ts`, which registers
   `MicrosoftEntraID(...)` with no `id` override, so it keeps the
   library's default id `microsoft-entra-id`).
6. Click **Register**.
7. On the app's **Overview** page, copy:
   - **Application (client) ID** → this becomes
     `AUTH_MICROSOFT_ENTRA_ID_ID`.
   - **Directory (tenant) ID** → you'll use this to build
     `AUTH_MICROSOFT_ENTRA_ID_ISSUER` below.
8. Go to **Certificates & secrets** → **Client secrets** → **New client
   secret**. Set an expiry (24 months). Click **Add**.

   > **Warning — the secret VALUE is shown exactly once.** Copy it
   > immediately into your password manager or straight into `.env`.
   > Navigating away or refreshing the page means you cannot retrieve it
   > again — you'd have to delete the secret and create a new one.

   This value becomes `AUTH_MICROSOFT_ENTRA_ID_SECRET`.
9. Go to **API permissions** → **Add a permission** → **Microsoft Graph**
   → **Delegated permissions**. Confirm these are present (the first
   three are typically added by default when you register the app):
   - `openid`
   - `profile`
   - `email`
   - `User.Read`
10. Click **Grant admin consent for `<your tenant>`** and confirm. Without
    this step, users may hit a consent prompt or sign-in failure on first
    login.
11. Build the issuer URL using the Directory (tenant) ID from step 7:

    ```
    https://login.microsoftonline.com/<Directory (tenant) ID>/v2.0
    ```

## You now have these keys set

```
AUTH_MICROSOFT_ENTRA_ID_ID=<Application (client) ID>
AUTH_MICROSOFT_ENTRA_ID_SECRET=<client secret VALUE>
AUTH_MICROSOFT_ENTRA_ID_ISSUER=https://login.microsoftonline.com/<Directory (tenant) ID>/v2.0
```

Paste these into `.env` on the server (see the runbook's "First deploy"
section) alongside `ADMIN_EMAILS` (comma-separated addresses that get the
`ADMIN` role automatically on first login).

## Verification

1. In an incognito/private browser window, visit `https://<domain>/login`.
2. Click the Microsoft sign-in button.
3. Sign in with corporate credentials.
4. You should land on the receipts screen, signed in.
5. If your email is listed in `ADMIN_EMAILS`, you should see the **Admin**
   nav item.

If sign-in fails with a redirect URI mismatch error, double-check the
redirect URI in step 5 matches `APP_URL` exactly (scheme + host) with the
`/api/auth/callback/microsoft-entra-id` suffix appended.
