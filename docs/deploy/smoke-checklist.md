# First-run smoke checklist

Run through this once, in order, right after a fresh production deploy
(after completing the [runbook](./runbook.md) and the four setup
walkthroughs: [Azure](./setup-azure.md), [Twilio](./setup-twilio.md),
[email-in](./setup-email-in.md), [SMTP2Go](./setup-smtp2go.md)). Each item
lists the action and what you should see.

- [ ] **1. Health check.**
  ```bash
  curl -s https://<domain>/api/health
  ```
  Expected: `{"ok":true}` (HTTP 200).

- [ ] **2. O365 login.** Visit `https://<domain>/login`, sign in with an
  address listed in `ADMIN_EMAILS`. Expected: lands on the receipts
  screen, signed in; the **Admin** nav item is visible.

- [ ] **3. Configure a test user's manager.** As admin, go to **Admin →
  Users**, set a manager for one non-admin test user. Expected: the
  assignment saves and shows on the user's row.

- [ ] **4. Web-upload a real receipt.** As the test user, upload a photo
  of a real receipt. Expected: scanned fields (vendor, amount, date,
  category guess) appear automatically — this exercises
  `ANTHROPIC_API_KEY`. Optional deeper check, run locally against the
  production key before or after deploy:
  ```bash
  npm run scan:regression
  ```

- [ ] **5. FX conversion.** Upload a receipt in USD (or any non-home
  currency). Expected: a CAD-converted amount is shown, using the FX rate
  for the receipt's purchase date.

- [ ] **6. Submit → manager email.** Submit the test user's expense
  report. Expected: the configured manager receives a branded
  approval-request email (via SMTP2Go).

- [ ] **7. Approve → submitter email.** As the manager, approve the
  report. Expected: the submitter receives a branded status email.

- [ ] **8. Text a receipt (Twilio path).** From a verified phone (Profile
  → verify phone first if not already done), text a receipt photo to the
  Twilio number. Expected: a confirmation text arrives, and the receipt
  appears in the queue with source **SMS**.

- [ ] **9. Email a receipt (mailbox intake path).** From your own O365
  account, email a receipt photo to the shared receipts mailbox
  (`RECEIPTS_MAILBOX`, per the [email-in setup doc](./setup-email-in.md)).
  Expected: within about a minute (the poll interval,
  `EMAIL_POLL_INTERVAL_SEC`), the receipt appears in the queue with
  source **EMAIL**, the message lands in the mailbox's **Processed**
  folder, and a confirmation email arrives.

- [ ] **10. Void cheque + Banking view.** Upload a void cheque image
  (Profile or wherever banking info is captured), then check **Finance →
  Banking**. Expected: the banking record appears, with account numbers
  shown masked/decrypted appropriately for a finance user.

- [ ] **11. Finance dashboard shows test spend.** Go to **Finance**
  (dashboard). Expected: the test report/receipt from steps 4–7 shows up
  in spend totals/charts.

- [ ] **12. Sage CSV export.** As finance, export the approved test report
  to Sage CSV (**Finance → Sage**). Expected: the file downloads and
  opens with a 56-column header row (confirmed against
  `src/lib/sage.ts`, `SAGE_HEADER`); each line's `LOCATION_ID` matches
  the test receipt's entity code (**Admin → Sage dimensions**) and
  `DEPT_ID` matches the owner's department code if one is assigned
  (**Admin → Users**), or is blank if not; `TAX_AMOUNT`/`TAX_DETAILID`
  populated (taxable name configured in **Admin → Sage dimensions**) —
  a receipt with no tax exports `TAX_AMOUNT "0.00"` and the exempt
  detail name (`"GST Exempt Purchase"` unless overridden); `AMOUNT` is
  the receipt's net (total minus tax) amount, not the gross total.

- [ ] **13. Backup exists and decrypts.** Confirm a nightly backup ran
  (backups are written at 03:17 UTC per `deploy/backup/crontab`):
  ```bash
  docker compose -f docker-compose.prod.yml exec backup ls -la /backups
  ```
  If none exists yet (e.g. same-day deploy, before 03:17 UTC), force one:
  ```bash
  docker compose -f docker-compose.prod.yml exec backup /backup.sh
  ```
  Expected: a new `expense-<timestamp>.sql.age` file appears. Copy it to
  your Mac and confirm it decrypts to valid SQL with the backup private
  key (see the runbook's restore-drill section for the exact commands):
  ```bash
  docker compose -f docker-compose.prod.yml cp backup:/backups/<file> .
  age -d -i backup-key.txt <file> | head
  ```
  Expected: readable `pg_dump` SQL output (e.g. `-- PostgreSQL database
  dump` header lines), not an error.

- [ ] **14. No-Redis boot.** With `REDIS_URL` unset and `QUEUE_DRIVER=auto`
  (the default — see [bare-metal.md](./bare-metal.md#4-single-process-vs-a-separate-worker)
  and [paas.md](./paas.md), the two deploy paths this exercises), run
  `npm start`. Expected:
  - The process boots cleanly — no Redis/`ioredis` connection errors in
    the log (there's nothing to connect to; `resolvedQueueDriver()` in
    `src/lib/queue/index.ts` resolves to `"postgres"` because
    `REDIS_URL` is unset, and `WORKER_MODE=embedded` starts the queue
    in-process — see `src/instrumentation.ts`).
  - `/login` serves.
  - Upload a receipt. Expected: it enqueues and scans — a row briefly
    appears in the `Job` table (`queue = 'scan-receipt'`) and then
    disappears (the Postgres driver `DELETE`s a job on successful
    completion — see `PgDriver.runOnce` in `src/lib/queue/pg-driver.ts`),
    and the scanned fields (vendor/amount/date/category) show up on the
    receipt same as with the Redis driver:
    ```sql
    SELECT * FROM "Job" ORDER BY "createdAt" DESC LIMIT 5;
    ```
  - Approve or decline a submitted report. Expected: the report-decision
    email job (`queue = 'send-email'`) runs the same way — briefly
    visible in `Job`, then gone — and the submitter's status email
    arrives.
