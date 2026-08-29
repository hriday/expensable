# Setup: Sage Intacct live connector

This registers a **web-services sender** with Sage Intacct so Finance can connect
the app directly to a Sage Intacct company and post approved expense reports as
A/P **Bills** over Intacct's XML Web Services gateway — the `sage-intacct-live`
export target. This is separate from the existing `sage-intacct` CSV target (a
downloadable Sage AP bill-import file, no connection required); see
[`../accounting-export.md`](../accounting-export.md) Section 4 for that target
and Sections 9–10 for how the two QuickBooks/Xero live connectors are shaped —
Sage's follows the same `LiveExportAdapter` pattern. For the rest of the deploy
— server prep, `.env`, bringing the stack up — see the [runbook](./runbook.md).

> **Sage has no OAuth.** Unlike QuickBooks and Xero, there is no consent-screen
> redirect. Sage Intacct's XML Web Services gateway authenticates every call
> with two layers of credentials: a per-deployment **sender ID/password** (set
> once, in `.env`, shared by every company this app ever connects to) and a
> per-company **user ID/password** (entered once through the app's Connect
> form and stored encrypted). `validateAndSaveSageConnection`
> (`src/lib/integrations/sage/connect.ts`) proves both work by minting a
> throwaway session (`probeSession`) before anything is saved — a bad sender
> or company credential surfaces as a clean error on the Connect form, and
> nothing is persisted.
>
> Sage is also a **single connection per deployment** — one company at a time
> (`src/lib/integrations/connection-store.ts` keeps one `AccountingConnection`
> row per provider), the same as the Xero connector.

## 1. Register a web-services sender ID

The sender ID/password is Sage Intacct's **application-level** web-services
license — it identifies *this app* to Intacct's XML gateway, separate from any
individual user login. It is not something you generate yourself; obtain it by
registering the integration with Sage Intacct (via your Intacct Marketplace
listing process, your Sage Intacct partner/reseller, or a support case opened
by your company's Intacct administrator) as a Web Services **Sender ID**. Sage
issues you a sender ID and a sender password for it. This is a one-time step
per deployment — the same sender credentials are reused for every Intacct
company you subsequently connect (though v1 of this connector only supports
one connection at a time; see the callout above).

Set the sender credentials in `.env` on the server:

```
SAGE_SENDER_ID=<web-services sender ID>
SAGE_SENDER_PASSWORD=<web-services sender password>
```

These are read by `sageSenderCreds()` (`src/lib/integrations/sage/client.ts`)
and are **server-only** — never stored in the database, never sent to the
browser. If either is unset, `sageSenderCreds()` throws, which the connect
route surfaces as a clean error rather than a crash; there's nothing else to
disable, leaving them blank in `.env.example` is the default.

Restart the app after setting these so the new environment variables are
picked up.

## 2. Create a dedicated, least-privilege web-services user in Sage Intacct

Do **not** point this connector at a human finance user's own Intacct login.
Create a separate Intacct user specifically for this integration:

- **Web services only** — Intacct lets you restrict a user to API access with
  no UI login; use that restriction so the credential can't also be used to
  sign into the Intacct web UI.
- **Scoped to Accounts Payable** — this connector only ever creates and
  reverses AP bills (`create_bill`/`reverse_bill`) and reads vendors
  (`readByQuery` on `VENDOR`); grant only what AP bill creation and vendor
  lookup require, not a broad admin role.
- **A strong, unique password** — generated, not reused from any other
  system.

This user's ID and password are what you enter in the Connect flow (step 3),
**not** the sender ID/password from step 1 — the two are different credential
layers. The password you enter is stored **encrypted at rest**
(`src/lib/integrations/connection-store.ts`'s `encryptField`, the same
AES-256-GCM field encryption used for banking numbers elsewhere in the app) —
never in plaintext in the database.

## 3. Connect the app to your Intacct company

As a FINANCE or ADMIN user, go to **Finance → Export** (`/finance/export`) and
set **Accounting target** to **Sage Intacct (live sync)** — distinct in the
dropdown from the plain **Sage Intacct** entry, which is the existing CSV
target (Section 4 of [`../accounting-export.md`](../accounting-export.md)) and
downloads a file instead of connecting to anything. Once **Sage Intacct (live
sync)** is selected, the page shows an inline **Connect** form instead of a
Download button (Sage has no redirect step — see the callout above). Fill in:

- **Company ID** — your Intacct company ID.
- **Web-services user ID** — the dedicated integration user's ID from step 2.
- **Password** — that user's password.

Submitting `POST`s to `/api/finance/integrations/sage/connect`
(`assertSameOrigin` + FINANCE/ADMIN gated), which validates the credentials
against Intacct before storing anything. On success the panel shows
**Connected · company \<Company ID\>**.

## 4. Configure the connector's own settings

Click **Edit Sage settings** (or go directly to **Finance → Rules**, which
renders the same `ExportSettingsCard`, driven by whichever export target is
currently active). With **Sage Intacct (live sync)** active, the form exposes:

| Field | Purpose |
| --- | --- |
| `payeeMode` | **A vendor per employee (by display name)** (default) or **One shared vendor for every report**. |
| `singleVendorId` | Required only in single-vendor mode — the Sage `VENDORID` every bill is billed against. |
| `postingMode` | **Submit** (post to the GL immediately) or **Draft** (stage in Sage for review) — the Intacct bill's `ACTION`. |
| `accountOverrides` | Optional `glCode` → Sage GL account number map, for when a category's `glCode` doesn't match the Intacct account number directly. |

**Per-employee mode requires an exact `VENDORID` match.** In per-employee mode
(`resolveVendorId`, `src/lib/integrations/sage/mapping.ts`), the connector
looks up the Sage vendor by `report.owner.displayName` and **fails closed** if
no vendor with that exact `VENDORID` exists — it never guesses or
auto-creates a vendor (Sage's vendor master is finance-owned). This is the
same convention the existing `sage-intacct` CSV export already uses for
`VENDOR_ID`, so if you've been using the CSV path for a given employee, the
matching vendor already exists in Intacct. Before enabling per-employee mode,
confirm each report owner who will be posted through this connector has a
Sage vendor whose `VENDORID` equals their display name exactly (case and
spelling) — an unmatched name blocks that one report's post with a clear
"Sage vendor not found" error rather than posting to the wrong vendor.

## 5. Tax detail names — configured on the CSV target, reused here

**This is easy to miss:** the live connector does **not** have its own tax
detail fields. It reads the taxable/exempt Sage `TAX_DETAILID` names from the
*existing* **Sage Intacct** (CSV) target's config — the `taxDetailTaxable` and
`taxDetailExempt` fields documented in
[`../accounting-export.md`](../accounting-export.md) Section 4 — **not** from
`sage-intacct-live`'s own config (`taxDetail()` in
`src/lib/integrations/sage/adapter.ts` explicitly reads
`getExportConfigField(ctx.settings, "sage-intacct", ...)`, the CSV target's
slice, regardless of which target is currently active).

Because **Finance → Rules** only ever renders the *active* target's settings
form, setting these fields requires a brief target switch:

1. On `/finance/export`, temporarily set **Accounting target** to **Sage
   Intacct** (the plain CSV entry).
2. Go to **Finance → Rules** (or **Admin → Sage dimensions**, which renders
   the same card) and set **Taxable TAX_DETAILID** to the Sage `TAX_DETAILID`
   name a taxed line should post against — there is **no default**; a taxed
   receipt cannot post at all until this is set. Optionally set **Exempt
   TAX_DETAILID** too (defaults to `"GST Exempt Purchase"` if left blank). Save.
3. Switch **Accounting target** back to **Sage Intacct (live sync)**.

Both targets read the same stored `exportConfig["sage-intacct"]` slice, so
this is a one-time setup step, not something you redo per export — but a
taxed receipt **will fail to post** through the live connector with a "Sage
taxable tax-detail name is not configured" error if `taxDetailTaxable` was
never set here, even though that field lives under the CSV target's settings
screen.

## You now have these keys set

```
SAGE_SENDER_ID=<web-services sender ID from step 1>
SAGE_SENDER_PASSWORD=<web-services sender password from step 1>
```

Plus, stored encrypted through the app (not in `.env`): the Company ID and
web-services user credentials entered in step 3.

## Verification

1. On `/finance/export` with **Sage Intacct (live sync)** selected, the
   connection banner should show a green **Connected** badge, followed by
   `company <Company ID>`.
2. A failed Connect attempt (bad sender creds, bad company creds, or a user
   without web-services access) surfaces as a clean error on the Connect form
   — check the server log for the underlying `SageApiError` if the message
   isn't clear; sender/user passwords are never logged.
3. For a full end-to-end check — configuring the connector, posting a real
   bill, and voiding it — run through [smoke-sage.md](./smoke-sage.md) against
   a Sage Intacct **sandbox** company before ever pointing this at a
   production Intacct company.
4. **Don't double-fire a post.** If two finance users click **Post** on the
   same report within the same brief window, each request can create its own
   Sage bill — Intacct doesn't enforce `externalid` uniqueness by default, so
   the app's own already-exported guard can't fully close that race.
   Configuring Intacct to enforce `externalid` uniqueness on `APBILL` closes
   the window.

## Currency

Bills post in the org home currency (**Admin → Settings → Reporting currency**, default CAD), sent as `basecurr`/`currency` on the AP bill. That currency must exist in the Sage Intacct company, or the post is rejected with Intacct's own error.
