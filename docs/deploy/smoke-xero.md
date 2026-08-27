# Xero Demo Company smoke checklist

Run through this once against your Xero **Demo Company** (Xero's own sandbox
organisation) before ever pointing the `xero-online` live connector at a real
production Xero organisation — and again after any change to
`src/lib/integrations/xero/*`. It exercises the whole path: connect, configure,
post an invoice, verify it in Xero, then void it and confirm the report can be
re-posted. Complete [setup-xero.md](./setup-xero.md) first
(`XERO_CLIENT_ID`/`XERO_CLIENT_SECRET` set). This is a manual sandbox exercise,
not part of the production [first-run smoke checklist](./smoke-checklist.md) —
Xero is an optional integration, not every deploy uses it.

- [ ] **1. Connect to the Demo Company.** As a FINANCE/ADMIN user, go to
  **Finance → Export** (`/finance/export`) and set **Accounting target**. The
  dropdown lists **"Xero" twice** (the `xero` CSV preset and the live
  `xero-online` target share the same label) — pick the **second** one; you'll
  know you picked correctly once the page shows a **Connect Xero** button
  instead of a Download button. Click **Connect Xero** and approve the consent
  screen for your **Demo Company** organisation (not a real organisation —
  double check the organisation name/list on Xero's consent screen). Expected:
  the panel shows **Connected · org \<your Demo Company's name\>** — the
  connector's post-consent `GET /connections` call reads Xero's own tenant
  name and stores it, so whatever your Demo Company is actually named in Xero
  is what shows here.

- [ ] **2. Configure the connector.** Click **Edit Xero settings** (or go
  directly to **Finance → Rules**). Set:
  - **Contact mode** — pick **A contact per employee (find-or-create)** for
    this run (exercises `resolveContactId`'s find-or-create path; you can test
    **One shared contact** separately with a `singleContactId` — a Xero
    `ContactID` — you've created in the Demo Company first).
  - **Default tax type** — a Xero `TaxType` code that exists in your Demo
    Company (**Accounting → Advanced → Tax rates** in the Xero UI, or query
    one via the API — a Demo Company ships with standard rates like `NONE`,
    `INPUT2`, `OUTPUT2`). Every posted invoice line without this set falls
    back to `NONE`. Every line posts the receipt's **gross** CAD amount
    regardless — Xero's own tax engine is not asked to compute anything on
    top (see [../accounting-export.md](../accounting-export.md)'s Xero
    section on v1 tax).
  - **Account overrides** — optional; leave empty first to exercise the
    validate-only auto-match path, described next.
  Click **Save**.

- [ ] **3. Map at least one GL code to a Xero account.** In your Demo
  Company's chart of accounts (**Accounting → Advanced → Chart of accounts**),
  note the account **code** for an expense account (e.g. "Travel - National",
  code `429`). In **Admin → Categories**, set a test category's **GL code** to
  that exact account code. Unlike QuickBooks (which auto-matches by account
  number *or* name), the Xero connector's `resolveAccounts` only recognizes an
  **exact account-code match** — a receipt's `glCode` is validated directly
  against the Demo Company's account codes (`queryAccounts()`), with no
  name-based fallback. If your test category's GL code doesn't match a Demo
  Company account code exactly, add an explicit entry under **Account
  overrides** (GL code → the Demo Company account's code) instead.

- [ ] **4. Approve one test report.** As a non-admin test user (the
  self-dealing guard blocks a FINANCE/ADMIN actor from posting or voiding
  their own report), submit and approve one expense report with one or two
  receipts under the category from step 3. Confirm the app's home currency is
  CAD (**Admin → Settings**, or check `homeCurrency` — the connector fails
  closed with "requires a CAD base currency for v1" otherwise, since Xero
  invoices always post `CurrencyCode: "CAD"`) and that each receipt's category
  has the GL code you mapped.

- [ ] **5. Post it to Xero.** Back on `/finance/export` (target still the live
  Xero one), the report should appear under **Exportable reports**. Select it
  and click **Post to Xero**. Expected: a **Post results** panel appears with
  a green check and a **View Invoice** link; the report moves from
  "Exportable" to "Already exported" on refresh.

- [ ] **6. Verify the invoice in Xero.** Click **View Invoice** (or sign in to
  the Demo Company directly and go to **Business → Bills to pay**). Expected:
  one **Awaiting Payment** invoice (Xero posts `Status: "AUTHORISED"`) dated
  the report's decision date, billed to a Contact matching your test user
  (find-or-create should have just created a new Contact named after them),
  one line per receipt with the mapped account code, the CAD amount, and the
  configured tax type; the invoice's total matches the report's total. Note
  the invoice number for reference.

- [ ] **7. Confirm idempotency.** Try posting the **same** report again
  (re-select it if it's still shown, or re-run step 5's POST directly against
  `/api/finance/integrations/xero/post`). Expected: the route responds with an
  "already exported" error for that report — it does not create a second
  invoice. (The underlying protection is two-layer: the app's own
  already-exported guard, plus a deterministic Xero `Idempotency-Key` Xero
  itself dedupes on if that guard were ever bypassed.)

- [ ] **8. Void it.** Under **Already exported**, click **Void** on the test
  report's row. Expected: the button shows "Voiding…" then the row disappears
  from "Already exported"; back in Xero, the invoice from step 6 now shows
  status **Voided** (**Business → Bills to pay**, with the "Voided" filter, or
  the invoice's own detail page) — this is a status change, **not** a
  deletion. Unlike QuickBooks (where Void deletes the Bill outright), the Xero
  invoice record still exists in the organisation, just marked `VOIDED`.

- [ ] **9. Confirm re-post works after voiding.** The report should now
  reappear under **Exportable reports** on `/finance/export` (voiding cleared
  `exportedAt` and the stored export ref). Post it again (repeat step 5).
  Expected: a **new** invoice is created in Xero (different invoice number
  than step 6, and a different Idempotency-Key under the hood — the connector
  derives it from the report's prior-void count, so a post after a void never
  collides with the voided invoice's key) and posts successfully — this is
  the "void-to-redo" path: void doesn't just undo the local record, it frees
  the report to be posted fresh.

- [ ] **10. Disconnect cleanly.** Click **Disconnect** on the connection
  banner. Expected: the panel reverts to "Not connected to Xero" and a fresh
  **Connect Xero** click restarts the OAuth flow from scratch (confirms the
  disconnect actually cleared the stored connection rather than just hiding it
  in the UI).

If any step fails, check the server log for `[xero callback]` /
`[xero disconnect]` warnings first (token exchange/refresh/revoke failures are
logged there without leaking token values), then compare your Demo Company's
account codes and tax type against exactly what you configured in step 2–3 —
most first-run failures are a mapping mismatch, surfaced as a clear "Xero
account mapping failed — unmatched glCode(s): …" error rather than a partial
post.
