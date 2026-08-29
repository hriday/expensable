# NetSuite live connector — setup

Posts approved expense reports into NetSuite as **Vendor Bills** over the REST Web
Services API, using OAuth 2.0. Because this app maps each **entity** to a NetSuite
**subsidiary**, a report whose receipts span multiple entities posts as **one Vendor
Bill per subsidiary**.

This is the live-sync target `netsuite-online`, distinct from the downloadable
`netsuite` CSV preset.

## 1. Create the integration record (OAuth 2.0)

In NetSuite, as an administrator:

1. **Setup → Integration → Manage Integrations → New.**
2. Give it a name (e.g. "Expensable"), enable **Token-Based Authentication** *off* and
   **OAuth 2.0** *on*.
3. Under OAuth 2.0, set:
   - **Scope:** `rest_webservices`.
   - **Redirect URI:** `<APP_URL>/api/finance/integrations/netsuite/callback`
     (for example `https://expenses.example.com/api/finance/integrations/netsuite/callback`).
     It must match byte-for-byte.
4. Save. NetSuite shows the **Client ID** (consumer key) and **Client Secret** once —
   copy both now.

You also need your **Account ID** (Setup → Company → Company Information → "Account ID",
e.g. `1234567`, or `1234567_SB1` for a sandbox).

Ensure the REST Web Services feature is enabled (Setup → Company → Enable Features →
SuiteCloud → **REST Web Services**), and that the signing-in user's role can create
Vendor Bills.

## 2. Environment

Set these on the server (one NetSuite account per deployment):

```
NETSUITE_ACCOUNT_ID=1234567_SB1
NETSUITE_CLIENT_ID=…
NETSUITE_CLIENT_SECRET=…
```

The connector builds the account-specific URLs from the account id (the id's underscores
lowercase to hyphens for the host, e.g. `1234567_SB1` → `1234567-sb1.suitetalk.api.netsuite.com`).

## 3. Connect

In **Finance → Export**, choose **NetSuite (live sync)** as the target and click
**Connect NetSuite**. You're redirected to NetSuite to authorize (the flow uses OAuth 2.0
with PKCE); on approval you're returned and the connection is stored encrypted.

## 4. Configure

Under the connector's settings:

- **Vendor mode** — `single` (bill every report to one vendor; set **Single vendor id** to
  the NetSuite vendor internal id) or `per-employee` (resolve the vendor by the employee's
  NetSuite `entityId`; fails closed if no matching vendor exists — create it in NetSuite or
  use single-vendor mode).
- **subsidiaryMap** — **required.** A map of this app's **entity code → NetSuite subsidiary
  internal id** (e.g. `{ "CA": "1", "US": "2" }`). This drives the per-subsidiary split. A
  receipt whose entity isn't mapped fails closed with a clear error.
- **Approval status** — `approved` (default; posts to the ledger immediately) or
  `pendingApproval` (creates the bill for review inside NetSuite).
- **accountOverrides** *(optional)* — a map of category **glCode → NetSuite account internal
  id**, when a category's glCode isn't already the account internal id. glCode is validated
  against the chart of accounts; an unmatched code fails closed.
- **departmentMap / locationMap / classMap** *(optional)* — this app's department/entity
  code → NetSuite department/location/class internal ids, applied per expense line.

## Notes

- Bills use the vendor bill **expense** sublist (GL-coded expenses), one line per receipt,
  amount in **CAD** (v1 is CAD-only). No tax breakdown is pushed — NetSuite computes tax via
  its own tax codes.
- **Idempotency:** each bill is written by `upsert`-by-external-id, so a retried post never
  duplicates a bill. A **void** deletes every Vendor Bill for the report (NetSuite has no
  clean vendor-bill reversal); it fails if a bill already has payments applied.
- Two finance users posting the same report in the same brief window can each create a bill
  (NetSuite doesn't enforce external-id uniqueness by default) — don't double-fire a post.

## Currency

Bills post in the org home currency (**Admin → Settings → Reporting currency**, default CAD). Enable Multiple Currencies in NetSuite and set the vendor/subsidiary to transact in that currency, or the post is rejected with NetSuite's own error.
