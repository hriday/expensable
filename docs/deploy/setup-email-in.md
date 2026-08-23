# Setup: email-a-receipt intake

This wires up a dedicated shared mailbox (e.g. `receipts@company.com`)
that employees email a receipt photo to. The app polls this mailbox via
Microsoft Graph (app-only, client-credentials) — there is no inbound SMTP
port, no MX record, and no DKIM prerequisite to manage. This is the
**primary intake path for O365 tenants**. For the rest of the deploy —
server prep, `.env`, bringing the stack up — see the
[runbook](./runbook.md).

Graph credentials reuse the same Entra app registration set up in
[setup-azure.md](./setup-azure.md) — this doc only adds the Graph
**Application** permission and the mailbox-scoping policy on top of it.
Sandbox and production each need their **own** app registration; see the
runbook's "Sandbox + production" section.

## Steps

1. **Create the shared mailbox.** M365 admin center → **Teams & groups**
   → **Shared mailboxes** → **Add a shared mailbox**. Name it (e.g.
   `receipts@<domain>`). No license is required for a shared mailbox.

2. **Grant the Graph application permission.** In the same Azure app
   registration used for sign-in (from `setup-azure.md`): **API
   permissions** → **Add a permission** → **Microsoft Graph** →
   **Application permissions** → add both:
   - `Mail.Read`
   - `Mail.ReadWrite`

   `Mail.ReadWrite` is the one that actually matters — the poller marks
   messages read and moves them into `Processed`/`Rejected` folders
   (`src/lib/mailbox-poll.ts`), and `Mail.Read` alone cannot do either.
   `Mail.Read` is listed for completeness/least-surprise if you're
   auditing permissions later, but `Mail.ReadWrite` is what makes polling
   work.

   Click **Grant admin consent for `<your tenant>`** and confirm.

3. **Scope the permission — REQUIRED.**

   > **Warning.** An unscoped `Mail.ReadWrite` application permission can
   > read and modify **every mailbox in the tenant**, not just the
   > receipts mailbox. You must restrict it with an Exchange Online
   > Application Access Policy before this is safe to run. Skipping this
   > step means the app registration's client secret alone is enough to
   > read anyone's inbox.

   Prerequisite: connect to Exchange Online PowerShell as a Global/Exchange
   admin:

   ```powershell
   Connect-ExchangeOnline
   ```

   Create a mail-enabled security group containing only the receipts
   mailbox, then scope the app's Graph access to that group:

   ```powershell
   # 1. Create a mail-enabled security group for the policy scope
   New-DistributionGroup -Name "Expense Receipts Mailbox Policy" `
     -Type Security `
     -PrimarySmtpAddress receipts-policy@<domain>

   # 2. Add the receipts mailbox as the only member
   Add-DistributionGroupMember -Identity "Expense Receipts Mailbox Policy" `
     -Member receipts@<domain>

   # 3. Restrict the app's application permissions to that group
   New-ApplicationAccessPolicy -AppId <client-id> `
     -PolicyScopeGroupId "Expense Receipts Mailbox Policy" `
     -AccessRight RestrictAccess `
     -Description "Expense app: receipts mailbox only"
   ```

   `<client-id>` is `AUTH_MICROSOFT_ENTRA_ID_ID` (the same app registration
   from step 2).

   Verify the policy in **both** directions:

   ```powershell
   # Should report Granted
   Test-ApplicationAccessPolicy -AppId <client-id> -Identity receipts@<domain>

   # Should report Denied - any other mailbox in the tenant
   Test-ApplicationAccessPolicy -AppId <client-id> -Identity someone-else@<domain>
   ```

   Policy propagation can take **up to ~30 minutes** — if
   `Test-ApplicationAccessPolicy` doesn't show the expected result
   immediately, wait and re-check before assuming something's wrong.

4. **`.env` on the server:**

   ```
   RECEIPTS_MAILBOX=receipts@<domain>
   EMAIL_POLL_ENABLED=1
   EMAIL_POLL_INTERVAL_SEC=60
   RECEIPTS_EMAIL_ADDRESS=receipts@<domain>
   ```

   `RECEIPTS_MAILBOX` is the mailbox address the worker polls via Graph.
   `RECEIPTS_EMAIL_ADDRESS` should be the **same address** — it's used
   for UI copy and confirmation-related text, not for polling itself.
   Graph credentials come from `AUTH_MICROSOFT_ENTRA_ID_ID` /
   `AUTH_MICROSOFT_ENTRA_ID_SECRET` (already set from `setup-azure.md`);
   the tenant id is parsed from `AUTH_MICROSOFT_ENTRA_ID_ISSUER`.

5. **Restart the worker** so it picks up the new env values:

   ```bash
   docker compose -f docker-compose.prod.yml up -d worker
   ```

## You now have these keys set

```
RECEIPTS_MAILBOX=receipts@<domain>
EMAIL_POLL_ENABLED=1
EMAIL_POLL_INTERVAL_SEC=60
RECEIPTS_EMAIL_ADDRESS=receipts@<domain>
```

## Verification

1. From your own O365 account (with a user record in the app whose email
   matches the sending address), email a photo of a receipt as an
   attachment to the receipts mailbox address.
2. Within about a minute (the default poll interval,
   `EMAIL_POLL_INTERVAL_SEC=60`), the receipt should appear in your
   queue, unfiled, with source **EMAIL**; the message should move out of
   the mailbox's inbox into its **Processed** folder (created
   automatically on first use); and you should receive a confirmation
   email back.
3. If it doesn't appear, check `docker compose -f docker-compose.prod.yml
   logs -f worker` for `mailbox-poll` errors, and check the mailbox's
   **Rejected** folder plus the app's audit log for an
   `inbound_email.rejected` entry (reasons include `unknown sender` or
   `no usable attachments`).

---

## Appendix: self-hosted SMTP fallback (non-O365 tenants)

Tenants that aren't on O365 (so Graph app-only polling above doesn't
apply) can fall back to the worker's built-in SMTP receiver instead:
`SMTP_INBOUND_ENABLED=1`, and restore the host port mapping on the
`worker` service in `docker-compose.prod.yml`
(`ports: ["25:2525"]` — removed by default because the mailbox path
above needs no inbound port). This path requires a dedicated MX record,
inbound port 25 reachable from the internet (some cloud providers block
this by default), and DKIM/SPF alignment on the sending domain, or mail
is silently rejected with no bounce. O365 tenants should always prefer
the mailbox-polling path above instead.
