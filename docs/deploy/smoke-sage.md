# Sage Intacct sandbox smoke checklist

Run through this once against a Sage Intacct **sandbox** company before ever
pointing the `sage-intacct-live` live connector at a real production Intacct
company — and again after any change to `src/lib/integrations/sage/*`. It
exercises the whole path: connect, configure, post one bill, verify it in
Intacct, then void it and confirm the report can be re-posted. Complete
[setup-sage-live.md](./setup-sage-live.md) first (`SAGE_SENDER_ID`/
`SAGE_SENDER_PASSWORD` set, a dedicated web-services user created in the
sandbox company). This is a manual sandbox exercise, not part of the
production [first-run smoke checklist](./smoke-checklist.md) — Sage live sync
is an optional integration, not every deploy uses it.

- [ ] **1. Connect to the sandbox company.** As a FINANCE/ADMIN user, go to
  **Finance → Export** (`/finance/export`) and set **Accounting target** to
  **Sage Intacct (live sync)** — distinct in the dropdown from the plain
  **Sage Intacct** entry, which is the CSV target. Once selected, the page
  shows an inline **Connect** form (Company ID, web-services user ID,
  password) instead of a Download button. Enter your sandbox company's ID and
  the dedicated web-services user's credentials, then submit. Expected: the
  panel shows **Connected · company \<your sandbox Company ID\>** — the
  connect route validated the credentials against Intacct (`probeSession`)
  before storing anything, so a bad password never reaches this state.

- [ ] **2. Set the shared tax-detail names on the CSV target first.** The live
  connector reads `taxDetailTaxable`/`taxDetailExempt` from the **existing**
  `sage-intacct` (CSV) target's config, not from its own — see
  [setup-sage-live.md](./setup-sage-live.md)'s "Tax detail names" section. On
  `/finance/export`, temporarily switch **Accounting target** to **Sage
  Intacct** (the plain CSV entry), go to **Finance → Rules**, and set
  **Taxable TAX_DETAILID** to a `TAX_DETAILID` name that exists in your
  sandbox company (**Tax → Setup → Tax Details** in the Intacct UI). Leave
  **Exempt TAX_DETAILID** as its default (`"GST Exempt Purchase"`) unless
  your sandbox uses a different exempt detail name. Save, then switch
  **Accounting target** back to **Sage Intacct (live sync)**.

- [ ] **3. Configure the live connector's own settings.** Still on **Finance
  → Rules** (now showing the Sage Intacct (live sync) form since that's the
  active target again), set:
  - **Vendor mode** — pick **A vendor per employee (by display name)** for
    this run (exercises `resolveVendorId`'s find-or-fail path). You can test
    **One shared vendor** separately with a `singleVendorId` — a Sage
    `VENDORID` you've created in the sandbox first.
  - **Posting mode** — **Submit**, so the bill posts to the GL immediately
    and is visible without an extra approval step in Intacct. (**Draft**
    stages the bill for review instead — useful for a later run, but Submit
    makes this checklist's verification steps simpler.)
  - **Account overrides** — optional; leave empty first to exercise the
    validate-by-account-number path, described next.
  Click **Save**.

- [ ] **4. Create a matching Sage vendor for your test user.** Per-employee
  mode fails closed if no vendor exists — see
  [setup-sage-live.md](./setup-sage-live.md)'s note on this. In your sandbox
  company (**Accounts Payable → Vendors**), create (or confirm) a vendor
  whose **Vendor ID** exactly matches your test user's display name in this
  app (**Admin → Users**, or however you'll check `displayName`). Case and
  spelling must match exactly — `resolveVendorId` does an exact lookup, no
  fuzzy match.

- [ ] **5. Map at least one GL code to a Sage account.** In your sandbox
  company's chart of accounts (**General Ledger → Accounts**), note the
  account **number** for an expense account. In **Admin → Categories**, set a
  test category's **GL code** to that exact account number. If your test
  category's GL code doesn't match a sandbox account number directly, add an
  explicit entry under **Account overrides** (GL code → the sandbox account
  number) instead.

- [ ] **6. Approve one test report.** As a non-admin test user (the
  self-dealing guard blocks a FINANCE/ADMIN actor from posting or voiding
  their own report), submit and approve one expense report with one or two
  receipts under the category from step 5 — include at least one **taxed**
  receipt, to exercise the tax-detail path configured in step 2. Confirm the
  app's home currency is CAD (**Admin → Settings**, or check `homeCurrency`
  — the connector fails closed with "requires a CAD base currency for v1"
  otherwise) and that each receipt's category has the GL code you mapped.

- [ ] **7. Post it to Sage.** Back on `/finance/export` (target still the live
  Sage one), the report should appear under **Exportable reports**. Select it
  and post. Expected: a **Post results** panel appears with a green check;
  the report moves from "Exportable" to "Already exported" on refresh.

- [ ] **8. Confirm the AP bill in Intacct.** Sign in to the sandbox company
  and go to **Accounts Payable → Bills**. Expected: one new bill (status
  reflecting the **Submit** posting mode from step 3 — i.e. posted, not
  draft), dated the report's decision date, billed to the vendor from step 4,
  one line per receipt with the mapped GL account, the **net** CAD amount
  (gross minus tax — a tip is not tax and stays in the net amount), and the
  tax line(s) carrying the tax-detail name from step 2. Open the bill's
  detail and note its **BILL_NO** (rendered from the configured template,
  e.g. `20260828-000-EXP` for the first bill exported that day — see
  [`../accounting-export.md`](../accounting-export.md) Section 4 for the
  templating rules) and its **externalid** (a 32-character hex string derived
  from the report id — not user-visible in the Intacct UI by default, but
  queryable via `readByQuery` on `APBILL` if you need to confirm it directly;
  this is what `findBillByExternalId` uses for idempotency).

- [ ] **9. Confirm idempotency.** Try posting the **same** report again
  (re-select it if it's still shown, or re-run step 7's POST directly against
  `/api/finance/integrations/sage/post`). Expected: the route responds with
  an "already exported" error for that report — it does not create a second
  bill. (The underlying protection is two-layer: the app's own
  already-exported guard, plus `findBillByExternalId` on the same
  deterministic `externalid` if that guard were ever bypassed.) Note this
  only protects sequential posts of the same report — if two finance users
  click **Post** on the same report within the same brief window, each
  request can race past the guard and create its own Sage bill, since
  Intacct doesn't enforce `externalid` uniqueness by default. Don't double-fire
  a post in production; configuring Intacct to enforce `externalid` uniqueness
  on `APBILL` closes this window.

- [ ] **10. Void it.** Under **Already exported**, click **Void** on the test
  report's row. Expected: the row disappears from "Already exported"; back in
  Intacct, the bill from step 8 now shows a **reversal** — Sage's
  `reverse_bill` posts a reversing entry dated today rather than deleting the
  original bill, so both the original bill and its reversal remain visible in
  **Accounts Payable → Bills**. This is a status/reversal change, **not** a
  deletion, the same convention the Xero connector uses (unlike QuickBooks,
  where Void deletes the Bill outright).

- [ ] **11. Confirm re-post works after voiding.** The report should now
  reappear under **Exportable reports** on `/finance/export` (voiding cleared
  `exportedAt` and the stored export ref). Post it again (repeat step 7).
  Expected: a **new** bill is created in Intacct (a different `RECORDNO` and
  a different `externalid` under the hood — the connector derives it from the
  report's prior-void count, so a post after a void never collides with the
  reversed bill's key) and posts successfully — this is the "void-to-redo"
  path: void doesn't just undo the local record, it frees the report to be
  posted fresh.

- [ ] **12. Disconnect cleanly.** Click **Disconnect** on the connection
  banner. Expected: the panel reverts to "Not connected" and a fresh Connect
  attempt restarts the flow from scratch (confirms the disconnect actually
  cleared the stored connection rather than just hiding it in the UI).

If any step fails, check the server log for a `SageApiError` message first
(sender/user passwords are never logged, only the error text), then compare
your sandbox company's account numbers, vendor IDs, and tax detail names
against exactly what you configured in steps 2–5 — most first-run failures
are a mapping mismatch or a missing tax-detail configuration (step 2 is easy
to skip since it lives under the CSV target's settings screen, not the live
connector's own). Voiding a bill Intacct already considers reversed is
treated as success (idempotent from the caller's side); a "period is locked"
fault from Intacct on void is a real error and surfaces as one — nothing
local changes when that happens.
