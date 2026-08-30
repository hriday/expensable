# Setup: QuickBooks Online live connector

This registers the app with an [Intuit Developer](https://developer.intuit.com)
account so Finance can connect the app directly to a QuickBooks Online
company and post approved expense reports as A/P **Bills** over the API —
the `quickbooks-online` export target. This is separate from the plain
`quickbooks` CSV preset (a downloadable file, no connection required); see
[../accounting-export.md](../accounting-export.md)'s "Live connectors"
section for how the two differ and what the live connector actually posts.
For the rest of the deploy — server prep, `.env`, bringing the stack up —
see the [runbook](./runbook.md).

> QuickBooks Online is a **single connection per deployment** — one
> QuickBooks company at a time (`src/lib/integrations/connection-store.ts`
> keeps one `AccountingConnection` row per provider). If you want a sandbox
> company to test against and a separate production company later, connect
> to sandbox first, verify with [smoke-quickbooks.md](./smoke-quickbooks.md),
> then disconnect and reconnect to production when you're ready to go live
> — you don't need two app registrations for this the way Entra needs
> separate tenants, but you do need Intuit's separate **Development** and
> **Production** keys (see step 4 below).

## Steps

1. Sign in to [developer.intuit.com](https://developer.intuit.com) and go
   to **Dashboard** → **Create an app**.
2. Choose the **QuickBooks Online and Payments** app type (this is the API
   family that includes the Accounting scope the connector uses).
3. Name it (e.g. "Expense App — Production") and select the scope
   **`com.intuit.quickbooks.accounting`** — the only scope this connector
   requests (`qboOAuthConfig()` in
   `src/lib/integrations/quickbooks/client.ts` hardcodes it; there is no
   Payments/Payroll scope in play here).
4. Open the app's **Keys and credentials** tab. Intuit splits credentials
   into two independent sections:
   - **Development** — a Client ID/Secret pair that only works against
     **sandbox** companies (Intuit gives every developer account a free
     sandbox company to test with, under **Sandbox** in the left nav).
   - **Production** — a separate Client ID/Secret pair, issued once Intuit
     approves the app for production use, that only works against real
     QuickBooks Online companies.

   Which pair you use maps directly to `QBO_ENVIRONMENT` below — there is
   no single "the" client id: a sandbox deployment uses the Development
   pair, a production deployment uses the Production pair.
5. Under the same **Keys and credentials** tab, add a **Redirect URI**:

   ```
   https://<domain>/api/finance/integrations/quickbooks/callback
   ```

   Replace `<domain>` with your app's public domain (the same value as
   `APP_URL` in `.env`, without the scheme). This exact path is what
   `callbackRedirectUri()`
   (`src/lib/integrations/quickbooks/oauth-routes.ts`) builds from
   `APP_URL` (falling back to `AUTH_URL`) — Intuit requires the
   authorize-time and token-exchange-time redirect URI to match
   byte-for-byte, so a mismatch here surfaces as an OAuth error on the
   Intuit consent screen, not a silent failure.

   If you're testing locally against a sandbox company before deploying,
   add a second redirect URI for your dev origin, e.g.
   `http://localhost:3000/api/finance/integrations/quickbooks/callback` —
   Intuit lets an app register multiple redirect URIs and only requires
   the one actually used in a given request to match.
6. Copy the Client ID and Client secret for whichever environment you're
   setting up (step 4).
7. Set these in `.env` on the server:

   ```
   QBO_CLIENT_ID=<Client ID>
   QBO_CLIENT_SECRET=<Client secret>
   QBO_ENVIRONMENT=sandbox   # or "production"
   ```

   `QBO_ENVIRONMENT` selects which Intuit API host the connector talks to
   (`qboApiBase()` in `client.ts`:
   `sandbox-quickbooks.api.intuit.com` vs `quickbooks.api.intuit.com`) —
   it does not read anything off the OAuth token itself, so it must match
   the credential pair from step 4 or every API call after a successful
   connect will fail with an auth error. Any value other than the literal
   `sandbox` is treated as `production` (`resolveEnvironment()` defaults
   safe-side to production), so leave it unset or misspelled only if you
   mean production.

   If `QBO_CLIENT_ID`/`QBO_CLIENT_SECRET` are left empty, the connector
   simply isn't usable yet — `qboOAuthConfig()` throws, which the connect
   route surfaces as a clean error rather than a crash. There's nothing
   else to disable; leaving them blank in `.env.example` is the default.
8. Restart the app so the new environment variables are picked up.
9. As a FINANCE or ADMIN user, go to **Finance → Export**
   (`/finance/export`), set **Accounting target** to
   **QuickBooks Online (live sync)**, and click **Connect QuickBooks**.
   This redirects to Intuit's consent screen (`appcenter.intuit.com`); after
   you pick a company and approve, Intuit redirects back to the callback
   URL from step 5 and the app stores the connection.
10. Configure the connector's own settings (vendor mode, default tax code,
    A/P account, GL-code overrides) from the same page's **Edit QuickBooks
    settings** link, which opens **Finance → Rules**
    (`/finance/rules`) — see
    [../accounting-export.md](../accounting-export.md) for what each field
    means.

## You now have these keys set

```
QBO_CLIENT_ID=<Client ID from the Development or Production keys tab>
QBO_CLIENT_SECRET=<Client secret from the same tab>
QBO_ENVIRONMENT=sandbox   # or "production"
```

## Verification

1. On `/finance/export` with the target set to **QuickBooks Online (live
   sync)**, the connection banner should show a green **Connected** badge,
   followed by the QuickBooks realm (company) id — the app has no way to
   display the company's human-readable name today, only this id; see the
   note in [../accounting-export.md](../accounting-export.md).
2. If you instead see a 403 from
   `/api/finance/integrations/quickbooks/callback`, that's the callback's
   OAuth state/CSRF check failing — not a redirect-URI problem (a
   redirect-URI mismatch is caught by Intuit on its own consent screen,
   before your browser ever reaches this app's callback). A 403 here
   usually means cookies were blocked in the browser you used, or the
   10-minute state cookie (set at the start of the connect flow) expired
   before you finished the consent screen — retry the connect from
   `/finance/export`. If the failure instead happens on Intuit's own
   consent screen (before any redirect back to this app), double-check
   the redirect URI in step 5 matches `APP_URL` exactly (scheme + host)
   with the `/api/finance/integrations/quickbooks/callback` suffix
   appended.
3. For a full end-to-end check — configuring the connector, posting a real
   Bill, and voiding it — run through
   [smoke-quickbooks.md](./smoke-quickbooks.md) against a sandbox company
   before ever pointing this at production.

## Currency

Bills post in the org home currency (**Admin → Settings → Reporting currency**, default CAD). Enable Multicurrency in QuickBooks and set the vendor/account to that currency, or the post is rejected with QuickBooks' own error.
