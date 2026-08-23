# Setup: SMTP2Go (transactional email)

This wires up outbound branded email — manager approval requests,
submitter status emails, and inbound-receipt confirmation emails. For the
rest of the deploy — server prep, `.env`, bringing the stack up — see the
[runbook](./runbook.md).

## Steps

1. Create an account at [smtp2go.com](https://www.smtp2go.com) (or sign in
   to your organization's existing account).
2. Go to **Settings** → **API Keys** → **Add API Key**.
3. Give it a name (e.g. "Expense App — Production") and grant it
   **Email API** permission (no other permission is needed).
4. Copy the generated key → this becomes `SMTP2GO_API_KEY`.
5. Go to **Sender Domains** (or **Settings** → **Sender Domains**) → **Add
   Domain**, and add the company domain you'll send from (e.g.
   `company.com`).
6. SMTP2Go will show you three CNAME records to publish: a DKIM record, a
   return-path (bounce) record, and a tracking record. Add all three in
   your DNS provider exactly as shown.
7. Wait for the domain's status to flip to **Verified** in the SMTP2Go
   dashboard.

   > **Warning — DNS propagation is not instant, and unverified-domain
   > mail is more likely to land in spam.** CNAME records can take
   > anywhere from a few minutes to a few hours to propagate, and mail
   > sent before the domain shows **Verified** (or from a domain lacking
   > DKIM/SPF alignment) has degraded deliverability and is much more
   > likely to be filtered as spam by the recipient's mail provider.
   > Don't test delivery immediately after adding the CNAME records —
   > wait for **Verified** status first, and check spam folders on your
   > first few test sends regardless.
8. In `.env` on the server, set `EMAIL_FROM` to an address on the
   verified domain, e.g.:

   ```
   EMAIL_FROM=expenses@<verified-domain>
   ```

## You now have these keys set

```
SMTP2GO_API_KEY=<API key>
EMAIL_FROM=expenses@<verified-domain>
```

## Verification

1. Log in as an employee with a manager configured, submit a test expense
   report.
2. The manager should receive a branded approval-request email from
   `EMAIL_FROM`.
3. If nothing arrives within a few minutes, check your spam folder (see
   the warning above about fresh DNS) and confirm the sender domain shows
   **Verified** in the SMTP2Go dashboard. `sendEmail()` logs and skips
   silently if `SMTP2GO_API_KEY` is empty — check the `web`/`worker`
   container logs for `[email]` skip messages if you suspect the key
   itself isn't set.
