# Setup: Xero live connector

This registers the app with a [Xero Developer](https://developer.xero.com) account
so Finance can connect the app directly to a Xero organisation and post approved
expense reports as A/P **Invoices** (Type `ACCPAY` — Xero's own UI calls these
"bills") over the API — the `xero-online` export target. This is separate from
the plain `xero` CSV preset (a downloadable file, no connection required); see
[../accounting-export.md](../accounting-export.md)'s "Live connectors" section
for how the two differ and what the live connector actually posts. For the rest
of the deploy — server prep, `.env`, bringing the stack up — see the
[runbook](./runbook.md).

> Unlike QuickBooks Online, **Xero has a single API host** — there is no
> sandbox/production split and no equivalent of `QBO_ENVIRONMENT`. Every Xero
> account also comes with a free **Demo Company** organisation, which is Xero's
> own sandbox: connect to it the same way you'd connect to a real organisation
> (pick it from the list on Xero's consent screen), verify with
> [smoke-xero.md](./smoke-xero.md), then disconnect and reconnect to your real
> organisation when you're ready to go live. One Client ID/Secret pair works
> against both — you don't need separate development/production keys the way
> Intuit issues for QuickBooks.
>
> Xero is also a **single connection per deployment** — one organisation at a
> time (`src/lib/integrations/connection-store.ts` keeps one
> `AccountingConnection` row per provider). If the authorized Xero login has
> access to more than one organisation, the connector uses whichever one Xero
> lists first (`GET /connections`) — there is no picker in this app; choose the
> right organisation on Xero's own consent screen before approving.

## Steps

1. Sign in to [developer.xero.com](https://developer.xero.com) and go to
   **My Apps** → **New app**.
2. Choose the **Web app** integration type (the authorization-code + refresh-
   token flow this connector uses — not "Mobile app", "Desktop app", or
   "Machine to machine").
3. Name it (e.g. "Expense App"), fill in the required company/application URL,
   and under **Redirect URI** add:

   ```
   https://<domain>/api/finance/integrations/xero/callback
   ```

   Replace `<domain>` with your app's public domain (the same value as
   `APP_URL` in `.env`, without the scheme). This exact path is what
   `callbackRedirectUri()` (`src/lib/integrations/xero/oauth-routes.ts`) builds
   from `APP_URL` (falling back to `AUTH_URL`) — Xero requires the authorize-
   time and token-exchange-time redirect URI to match byte-for-byte, so a
   mismatch here surfaces as an OAuth error on Xero's own consent screen, not a
   silent failure.

   If you're testing locally before deploying, add a second redirect URI for
   your dev origin, e.g.
   `http://localhost:3000/api/finance/integrations/xero/callback`.
4. Create the app, then open its **Configuration** tab. Copy the **Client ID**
   and click **Generate a secret** to get the **Client Secret** (shown once —
   store it now).
5. Set these in `.env` on the server:

   ```
   XERO_CLIENT_ID=<Client ID>
   XERO_CLIENT_SECRET=<Client secret>
   ```

   There is no `XERO_ENVIRONMENT` to set — the connector always talks to
   `https://api.xero.com` (`xeroOAuthConfig()`/`client.ts`'s `API_BASE`); which
   Xero organisation you're posting to is determined entirely by which one you
   authorize on Xero's consent screen (Demo Company vs a real organisation),
   not by an app setting.

   If `XERO_CLIENT_ID`/`XERO_CLIENT_SECRET` are left empty, the connector
   simply isn't usable yet — `xeroOAuthConfig()` throws, which the connect
   route surfaces as a clean error rather than a crash. There's nothing else
   to disable; leaving them blank in `.env.example` is the default.

   The scopes the connector requests are fixed in code, not configured in the
   Xero portal: `openid profile email accounting.transactions
   accounting.contacts accounting.settings offline_access` (`xeroOAuthConfig()`
   — `accounting.transactions` for posting/voiding invoices,
   `accounting.contacts` for the payee lookup/create, `accounting.settings`
   for reading the chart of accounts, `offline_access` for the refresh token).
6. Restart the app so the new environment variables are picked up.
7. As a FINANCE or ADMIN user, go to **Finance → Export** (`/finance/export`)
   and set **Accounting target** to **Xero (live sync)** — distinct in the
   dropdown from the plain **Xero** entry, which is the `xero` CSV preset
   (Section 3 of [../accounting-export.md](../accounting-export.md)) and
   downloads a file instead of connecting to anything. Once **Xero (live
   sync)** is selected, the page shows a **Connect Xero** button and a live
   post/void panel instead of a Download button. Click **Connect Xero**. This
   redirects to Xero's consent screen (`login.xero.com`); after you pick an
   organisation
   (including **Demo Company**, if that's what you're testing against) and
   approve, Xero redirects back to the callback URL from step 3 and the app
   stores the connection.
8. Configure the connector's own settings (contact mode, default tax type,
   account-code overrides) from the same page's **Edit Xero settings** link,
   which opens **Finance → Rules** (`/finance/rules`) — see
   [../accounting-export.md](../accounting-export.md) for what each field
   means.

## You now have these keys set

```
XERO_CLIENT_ID=<Client ID from the app's Configuration tab>
XERO_CLIENT_SECRET=<Client secret from the same tab>
```

## Verification

1. On `/finance/export` with **Xero (live sync)** selected, the
   connection banner should show a green **Connected** badge, followed by
   `org <organisation name>` — Xero's `GET /connections` call returns a
   human-readable tenant name, which the app stores and displays (unlike the
   QuickBooks connector, which only ever shows a realm id).
2. If you instead see a 403 from
   `/api/finance/integrations/xero/callback`, that's the callback's OAuth
   state/CSRF check failing — not a redirect-URI problem (a redirect-URI
   mismatch is caught by Xero on its own consent screen, before your browser
   ever reaches this app's callback). A 403 here usually means cookies were
   blocked in the browser you used, or the 10-minute state cookie (set at the
   start of the connect flow) expired before you finished the consent screen —
   retry the connect from `/finance/export`. A 502 from the same route means
   the code exchange or the post-consent `GET /connections` tenant lookup
   itself failed — check the server log for a `[xero callback]` line (token
   values are never logged, only the error message).
3. For a full end-to-end check — configuring the connector, posting a real
   invoice, and voiding it — run through [smoke-xero.md](./smoke-xero.md)
   against your Demo Company before ever pointing this at a production Xero
   organisation.

## Currency

Bills post in the org home currency (**Admin → Settings → Reporting currency**, default CAD). That currency must be enabled for the contact/account in Xero, or the post is rejected with Xero's own error.
