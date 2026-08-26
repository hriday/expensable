# QuickBooks Online sandbox smoke checklist

Run through this once against an Intuit **sandbox** company before ever
pointing the `quickbooks-online` live connector at a real production
QuickBooks company — and again after any change to
`src/lib/integrations/quickbooks/*`. It exercises the whole path: connect,
configure, post a Bill, verify it in QuickBooks, then void it and confirm
the report can be re-posted. Complete [setup-quickbooks.md](./setup-quickbooks.md)
first (`QBO_CLIENT_ID`/`QBO_CLIENT_SECRET` set to your **Development**
keys, `QBO_ENVIRONMENT=sandbox`). This is a manual sandbox exercise, not
part of the production [first-run smoke checklist](./smoke-checklist.md) —
QuickBooks is an optional integration, not every deploy uses it.

- [ ] **1. Connect to the sandbox company.** As a FINANCE/ADMIN user, go to
  **Finance → Export** (`/finance/export`), set **Accounting target** to
  **QuickBooks Online (live sync)**, click **Connect QuickBooks**, and
  approve the consent screen for your Intuit sandbox company (not a real
  company — double check the company name/list on Intuit's consent
  screen). Expected: the panel shows **Connected · realm `<realm id>`**.

- [ ] **2. Configure the connector.** Click **Edit QuickBooks settings**
  (or go directly to **Finance → Rules**). Set:
  - **Vendor mode** — pick **A vendor per employee (find-or-create)** for
    this run (exercises `resolveVendorId`'s find-or-create path; you can
    test **One shared vendor** separately with a `singleVendorId` you've
    created in the sandbox company first).
  - **Default tax code id** — a `TaxCode` id that exists in your sandbox
    company (**Taxes** in the sandbox QuickBooks UI, or query one via the
    API). Every posted Bill line without an override carries this code
    (`GlobalTaxCalculation: TaxExcluded` — the Bill posts gross amounts;
    QuickBooks does not compute tax on top). Required for this checklist,
    though the connector doesn't hard-require it.
  - **Account overrides** — optional; leave empty first to exercise the
    auto-match path (by account number, then by name), described next.
  Click **Save**.

- [ ] **3. Map at least one GL code to a QuickBooks account.** In your
  sandbox company's chart of accounts, note the account number or name for
  an expense account (e.g. "Meals and Entertainment", account number
  `6060`). In **Admin → Categories**, set a test category's **GL code** to
  match that account number (or name) exactly — this is what
  `resolveAccounts` auto-matches against. If your test category's GL code
  doesn't match any sandbox account by number or name, add an explicit
  entry under **Account overrides** (GL code → the sandbox account's
  QuickBooks id) instead.

- [ ] **4. Approve one test report.** As a non-admin test user (the
  self-dealing guard blocks a FINANCE/ADMIN actor from posting their own
  report), submit and approve one expense report with one or two receipts
  under the category from step 3. Confirm the app's home currency is CAD
  (**Admin → Settings**, or check `homeCurrency` — the connector fails
  closed with "requires a CAD base currency for v1" otherwise) and that
  each receipt's category has the GL code you mapped.

- [ ] **5. Post it to QuickBooks.** Back on `/finance/export` (target still
  QuickBooks Online), the report should appear under **Exportable
  reports**. Select it and click **Post to QuickBooks**. Expected: a
  **Post results** panel appears with a green check and a **View Bill**
  link; the report moves from "Exportable" to "Already exported" on
  refresh.

- [ ] **6. Verify the Bill in QuickBooks.** Click **View Bill** (or sign in
  to the sandbox company directly and go to **Expenses → Bills**).
  Expected: one Bill dated the report's decision date, vendor matching
  your test user (find-or-create should have just created a new Vendor
  named after them), one line per receipt with the mapped account, the
  CAD amount, and the configured tax code; the Bill's total matches the
  report's total. Note the QuickBooks-assigned Bill/Doc number for
  reference.

- [ ] **7. Confirm idempotency.** Try posting the **same** report again
  (re-select it if it's still shown, or re-run step 5's POST directly
  against `/api/finance/integrations/quickbooks/post`). Expected: the
  route responds with an "already exported" error for that report — it
  does not create a second Bill. (The underlying protection is two-layer:
  the app's own already-exported guard, plus a deterministic `requestid`
  Intuit itself dedupes on if that guard were ever bypassed.)

- [ ] **8. Void it.** Under **Already exported**, click **Void** on the
  test report's row. Expected: the button shows "Voiding…" then the row
  disappears from "Already exported"; back in QuickBooks, the Bill from
  step 6 is gone (deleted, not just voided-in-place — check **Expenses →
  Bills**, it should no longer be listed).

- [ ] **9. Confirm re-post works after voiding.** The report should now
  reappear under **Exportable reports** on `/finance/export` (voiding
  cleared `exportedAt` and the stored export ref). Post it again (repeat
  step 5). Expected: a **new** Bill is created in QuickBooks (different
  Bill/Doc number than step 6) and posts successfully — this is the
  "void-to-redo" path: void doesn't just undo the local record, it frees
  the report to be posted fresh.

- [ ] **10. Disconnect cleanly.** Click **Disconnect** on the connection
  banner. Expected: the panel reverts to "Not connected to QuickBooks
  Online" and a fresh **Connect QuickBooks** click restarts the OAuth flow
  from scratch (confirms the disconnect actually cleared the stored
  connection rather than just hiding it in the UI).

If any step fails, check the server log for `[qbo callback]` /
`[qbo disconnect]` warnings first (token exchange/refresh/revoke failures
are logged there without leaking token values), then compare your sandbox
company's account numbers/names and tax code id against exactly what you
configured in step 2–3 — most first-run failures are a mapping mismatch,
surfaced as a clear "QBO account mapping failed — unmatched glCode(s): …"
error rather than a partial post.
