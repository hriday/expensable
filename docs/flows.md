# End-to-End Flows

This document is for engineers who need to trace a user-visible journey —
"an employee texts a photo, what happens next?" — through the actual code,
not just the pieces involved. It walks all ten of the app's end-to-end
flows as a sequence diagram plus a numbered prose trace naming the real
files, functions, queues, and status values. It does not re-explain the
system's shape (containers, queues, external services) — see
`docs/architecture.md` for that — or field-level data semantics, see
`docs/data-guide.md`. Everything below reflects the code in this repository
at the time of writing.

Every flow's failure paths are described inline, next to the step that can
fail, rather than collected in an appendix.

## 1. Receipt intake — web upload

An employee drags a receipt photo (or PDF) onto the upload widget. The
happy path stores the file, queues a scan, and the receipt shows up
`PENDING` and then `SCANNED` moments later; a scan failure falls back to
manual entry rather than blocking the employee.

```mermaid
sequenceDiagram
    participant Browser
    participant API as POST /api/receipts
    participant Lib as createReceiptFromUpload
    participant DB as Postgres
    participant Queue as scan-receipt queue
    participant Worker as processScanJob

    Browser->>API: multipart upload (drag-drop file)
    API->>Lib: createReceiptFromUpload(userId, file, WEB)
    Lib->>Lib: validate MIME type + size, re-encode (sharp/heic-convert)
    Lib->>DB: create Receipt (scanStatus = PENDING)
    Lib->>Queue: enqueueScanReceipt(receipt.id)
    API-->>Browser: 201 receipt (PENDING)
    Queue->>Worker: scan job (attempts 3, 5s exponential backoff)
    Worker->>DB: update scanStatus SCANNED or FAILED
    Browser->>DB: view receipt (poll / revisit page)
    alt scanStatus FAILED
        Browser->>API: PATCH /api/receipts/[id] {markScanned: true}
        API->>DB: update scanStatus SCANNED (manual entry)
    end
```

1. `ReceiptUpload.tsx` performs no real client-side validation beyond the
   `accept` attribute (`image/jpeg,image/png,image/webp,image/heic,
   application/pdf`) — it just POSTs each file to `/api/receipts`.
2. `POST /api/receipts` (`src/app/api/receipts/route.ts`) requires a
   session and calls `createReceiptFromUpload(userId, file,
   ReceiptSource.WEB)` (`src/lib/receipt-files.ts`).
3. `createReceiptFromUpload` delegates storage to `storeReceiptUpload`,
   which validates in this order: `assertUploadSizeOk` rejects anything
   over `MAX_UPLOAD_MB` (default 15MB) with `"file too large (max
   ...MB)"`, then the MIME type is checked against the `ALLOWED` map
   (`image/jpeg`, `image/png`, `image/webp`, `image/heic`, `image/heif`,
   `application/pdf`) — anything else throws `"unsupported file
   type: ..."`.
4. `normalizeUploadBytes` converts HEIC/HEIF to JPEG via `heic-convert`
   and re-encodes/resizes any non-PDF image through `sharp` if either
   edge exceeds 2576px (`MAX_EDGE`) — the same unconditional re-encode
   `docs/architecture.md` describes as upload hardening.
5. The file is written to `RECEIPTS_DIR/<userId>/<uuid><ext>`
   (path-traversal checked), and a `Receipt` row is created (`ownerId`,
   `imagePath`, `source: WEB`, `scanStatus` defaulting to
   `ScanStatus.PENDING`).
6. `enqueueScanReceipt(receipt.id)` pushes a job onto the `scan-receipt`
   queue (`attempts: 3`, 5000ms exponential backoff) after the row is
   committed — there's no transaction to wrap since it's a single
   `create` call.
7. The worker's `processScanJob` (`src/jobs/scan-receipt.ts`) consumes
   the job (scan mechanics detailed in Flow 4) and ends in one of two
   states: `scanStatus: SCANNED` with extracted fields, or
   `scanStatus: FAILED` with `scanError` set, after up to 3 attempts.
8. A `FAILED` receipt shows a red banner in `ReceiptEditor.tsx`
   ("Automatic scanning failed: {scanError}. Enter the details
   manually.") with a "mark complete" checkbox. Saving submits `PATCH
   /api/receipts/[id]` with `markScanned: true`; `updateReceipt`
   (`src/lib/receipts.ts`) only allows this transition from `FAILED`,
   requires a non-empty merchant, a positive total, a 3-letter currency
   code, and a purchase date (else `"manual entry requires merchant, a
   positive total, currency, and purchase date"`), and on success sets
   `scanStatus: SCANNED, scanError: null` — the manual-entry fallback.
9. A `WEB`-sourced receipt never triggers the `send-notification` queue —
   the employee sees the status live in the app, unlike the SMS/EMAIL
   paths in Flows 2 and 3.
10. `ReceiptEditor.tsx`'s **Trip** field (Plan 22) is owner-scoped:
    `listTrips(ownerId)` (`src/lib/trips.ts`) returns only the receipt
    owner's own trips, rendered `<year> <email-local-part> : <name>`
    (`tripLabel()`, `src/lib/trip-label.ts` — derived at render time,
    never stored). The picker shows active trips (end date null/absent,
    or within 14 days of today, or a receipt was added to the trip in
    the last 60 days) plus whichever trip is currently assigned even if
    it's since gone inactive; every other trip sits under a "Past trips"
    `<optgroup>`. "New trip…" creates one inline via `POST /api/trips`
    without leaving the editor. Saving a `tripId` goes through the
    normal `PATCH /api/receipts/[id]`; `updateReceipt`
    (`src/lib/receipts.ts`) re-checks that the trip is owned by the
    *receipt's* owner (not just the caller) before attaching it,
    throwing `"trip not found"` otherwise — a guard against ever
    attaching another user's trip.

## 2. Receipt intake — text message

An employee MMS's a receipt photo to the company's Twilio number. The
webhook is a synchronous HTTP request (Section 1 of `architecture.md`
notes this runs inline on `web`, not as a queued job) that validates,
processes, and replies with TwiML in one round trip.

```mermaid
sequenceDiagram
    participant Sender as Phone (MMS)
    participant Twilio
    participant API as POST /api/twilio/inbound
    participant Lib as handleInboundMms
    participant DB as Postgres
    participant Queue as scan-receipt queue

    Sender->>Twilio: MMS with photo
    Twilio->>API: signed webhook POST
    API->>API: validateRequest(X-Twilio-Signature)
    alt signature invalid (or TWILIO_AUTH_TOKEN unset)
        API-->>Twilio: 403 invalid signature (or 503 if unconfigured)
    else signature valid
        API->>Lib: handleInboundMms(params)
        Lib->>DB: match verified phone to User
        alt no phone match, or no media attached
            Lib-->>API: TwiML: "not registered" / "text a picture"
        else match + media
            Lib->>Twilio: fetch MediaUrl (twilio.com host allowlist)
            Lib->>DB: createReceiptFromUpload(..., SMS)
            Lib->>Queue: enqueueScanReceipt
            Lib->>DB: AuditLog inbound_sms.accepted / .rejected
            Lib-->>API: TwiML: "Got it - N receipt(s)..."
        end
        API-->>Twilio: 200 text/xml TwiML reply
    end
```

1. `POST /api/twilio/inbound` (`src/app/api/twilio/inbound/route.ts`)
   returns **503** immediately, without attempting validation, if
   `TWILIO_AUTH_TOKEN` is unset — a fail-closed config gap, not a
   fail-open signature check (`docs/architecture.md` Section 7).
   Otherwise it validates `X-Twilio-Signature` via Twilio's
   `validateRequest(authToken, signature, url, params)` against the
   exact `APP_URL`-derived callback URL; an invalid signature returns
   **403** `{ error: "invalid signature" }`.
2. A valid request calls `handleInboundMms(params)`
   (`src/lib/twilio-inbound.ts`), which matches the sender:
   `db.user.findFirst({ phone: from, phoneVerifiedAt: { not: null } })`
   — the phone must be **verified**, not merely present. No match
   replies with TwiML telling the sender the number isn't registered;
   nothing is created or audited.
3. No `NumMedia`/no attachments replies asking for a photo — likewise
   nothing created or audited.
4. Each `MediaUrl{i}` is checked against `isAllowedTwilioMediaHost`
   (only `https://` and host `api.twilio.com`/`*.twilio.com` — an
   explicit SSRF guard, since the URL comes from webhook payload data)
   before `fetchTwilioMedia` downloads it, with one retry after 500ms
   for network errors or 5xx responses (not for 4xx).
5. Each fetched attachment goes through the same
   `createReceiptFromUpload(user.id, file, ReceiptSource.SMS)` pipeline
   as Flow 1 — same type/size checks, same `scan-receipt` enqueue. A bad
   attachment fails per-file, not aborting the rest of the message.
6. Outcome: `accepted > 0` writes `AuditLog{action:
   "inbound_sms.accepted", detail:{from,count,failed}}` and replies
   "Got it — N receipt(s) on the way..."; `accepted === 0` writes
   `"inbound_sms.rejected"` and replies with the failure reasons ("Try a
   JPEG, PNG, HEIC, or PDF under the size limit.").
7. The route wraps the reply in hand-built, escaped TwiML XML and
   returns `200 text/xml`; Twilio relays it back to the sender as an SMS
   reply.
8. Downstream is identical to Flow 1 (`PENDING`→`SCANNED`/`FAILED`,
   manual-entry fallback) with one addition: because `source = SMS`, the
   `send-notification` queue **is** enqueued after the scan resolves
   (success or the final failed attempt — see Flow 4, step 9).
   `smsCopy()` (`src/jobs/send-notification.ts`) texts back "We couldn't
   read that receipt — open {APP_URL} to enter it manually." on
   `FAILED`, or "Got it — {merchant}, {amount}. It's waiting in your
   receipts." (amount omitted if missing) on `SCANNED`, via `sendSms()`
   (`src/lib/sms.ts`), which keyless-skips (`{skipped:true}`, logs only)
   if `TWILIO_ACCOUNT_SID`/`TWILIO_AUTH_TOKEN` are unset. A receipt
   owner with no phone on file is skipped silently — there's no channel
   to notify on. (The literal guard is `if (receipt.owner.phone)` —
   phone presence, not `phoneVerifiedAt`; in practice the two always
   travel together since `phone.ts` only sets one alongside the other.)

## 3. Receipt intake — mailbox email

The default email-intake path polls a shared O365 mailbox on a schedule
rather than exposing an inbound port (see the "mailbox polling" design
decision in `docs/architecture.md` Section 10). Each polled message is
recorded before it's acted on, so a crash mid-processing reprocesses
safely instead of silently losing the message.

```mermaid
sequenceDiagram
    participant Scheduler as poll-inbox scheduler
    participant Graph as Microsoft Graph
    participant Lib as pollMailbox / processMessage
    participant DB as Postgres
    participant Queue as scan-receipt queue

    Scheduler->>Lib: tick (every EMAIL_POLL_INTERVAL_SEC, default 60s)
    Lib->>Graph: GET inbox unread messages (30s timeout, top 25)
    Graph-->>Lib: message list
    loop each message
        Lib->>DB: create InboundEmail (status = PENDING, unique messageId)
        alt unique violation (retried poll)
            Lib->>DB: resolveDuplicate (PENDING row = reprocess, terminal row = replay move)
        end
        Lib->>DB: match From against User.email OR a verified UserEmail (case-insensitive)
        alt no sender match
            Lib->>DB: status = REJECTED, reason = "unknown sender"
            Lib->>Graph: move message to "Rejected" folder
        else sender match
            Lib->>Graph: GET attachments
            Lib->>DB: createReceiptFromUpload(..., EMAIL) per attachment
            Lib->>Queue: enqueueScanReceipt
            alt zero attachments accepted
                Lib->>DB: status = REJECTED, reason = "no usable attachments"
                Lib->>Graph: move message to "Rejected" folder
            else one or more accepted
                Lib->>DB: status = PROCESSED
                Lib->>Graph: move message to "Processed" folder
            end
        end
    end
```

1. On worker boot, if `EMAIL_POLL_ENABLED=1`, `upsertPollInboxScheduler`
   upserts a single BullMQ Job Scheduler (fixed id
   `poll-inbox-scheduler`) ticking every `EMAIL_POLL_INTERVAL_SEC`
   seconds (default 60; an invalid/non-positive value falls back to 60
   with a logged warning). `workerConcurrency("poll-inbox")` is pinned
   to 1 (`src/lib/queue.ts`) because the dedupe below relies on exactly
   one in-progress insert per message — two concurrent runs would race
   on it.
2. Each tick's job (`src/jobs/poll-inbox.ts`) calls `pollMailbox()`
   (`src/lib/mailbox-poll.ts`). `graphEnabled()` gates it: a missing
   mailbox address, credentials, or tenant id makes it no-op `{0,0,0}`
   and logs a warning exactly once per process (a module-level flag),
   naming which piece is missing and never a secret value.
   `warnStuckPendingRows()` also logs (without blocking) if any
   `InboundEmail` row has sat `PENDING` for more than 24 hours.
3. It lists unread mail with `GET /users/{RECEIPTS_MAILBOX}/mailFolders/
   inbox/messages?$filter=isRead eq false&$top=25` via the Graph client
   (`src/lib/graph.ts`): every request (token and API calls alike) has a
   30-second timeout (`REQUEST_TIMEOUT_MS`, `AbortController`-based);
   access tokens are cached and refreshed 5 minutes before expiry, with
   one forced-refresh retry on a 401.
4. For each message, `db.inboundEmail.create({messageId:
   internetMessageId, status: PENDING, ...})` is written **before** any
   receipt exists for that message — the idempotency guard described in
   the `InboundEmail` model comment in `prisma/schema.prisma`. A unique
   violation (a retried poll hitting the same `messageId`) triggers
   `resolveDuplicate()`: if the existing row is still `PENDING` (a prior
   attempt crashed mid-processing), the message is reprocessed in full
   through `processMessage()`; if it's already `PROCESSED`/`REJECTED`,
   only the folder-move is replayed, since the pipeline already ran.
5. `processMessage()` sender-matches `InboundEmail.from` case-insensitively
   against `User.email` — or, since Plan 21, against a **verified**
   alternate address on `UserEmail` (`findUserByInboundAddress()` in
   `src/lib/user-emails.ts`, shared by both paths). Pending alternates
   never match. The accepted-audit's `detail.from` still records the
   actual sender address (the personal one), so provenance is preserved.
   No match sets `status: REJECTED, reason:
   "unknown sender"`, audits the rejection, and moves the message to the
   mailbox's "Rejected" folder (created on first use if absent, its id
   cached in-process).
6. If the sender matches and the message has attachments, they're
   fetched via Graph, filtered to file attachments, base64-decoded, and
   run through `processInboundAttachments()`
   (`src/lib/email-inbound.ts`), which filters by `isAllowedUploadType`
   and calls `createReceiptFromUpload(..., ReceiptSource.EMAIL)` per
   usable attachment — one email with several attachments can create
   several `Receipt` rows, and one bad attachment doesn't abort the
   others.
7. Zero usable attachments sets `status: REJECTED, reason:
   result.rejectedReason ?? "no usable attachments"`; one or more sets
   `status: PROCESSED, reason: null`, and the message is moved to the
   "Processed" folder. Any folder-resolve or move failure falls back to
   just marking the message read rather than aborting the rest of the
   batch.
8. No confirmation email is sent by the poller itself:
   `createReceiptFromUpload` only enqueues `scan-receipt`. The
   confirmation for an `EMAIL`-sourced receipt is sent later by
   `send-notification.ts` via the `receiptScannedEmail()` template, once
   the scan resolves (see Flow 4, step 9) — messages rejected at intake
   (unknown sender, no usable attachments) never reach that pipeline;
   only the `AuditLog` records them.

**Body-derived evidence: PDF-first, text fallback (Plan 17).** A message
that matches a sender but yields no usable attachment (inline-only
images, none at all, or every attachment individually rejected) isn't
rejected outright if it has a substantial HTML body — `mailbox-poll.ts`
attempts PDF rendering first: `renderEmailHtmlToPdf()` (`src/lib/
email-pdf.ts`) sanitizes the body (stripping `<script>`/`<iframe>`/
`<object>`/`<embed>` as a defensive belt) and renders it via headless
Chromium — JavaScript disabled, every network request aborted, a 15s
render timeout, capped at 2MB in / 10MB out — into a faithful PDF of the
email as the user saw it. The PDF bytes become a synthetic `email-body
.pdf` "attachment" fed through the exact same `processInboundAttachments()`
pipeline a real attachment uses (`detail.source: "body-pdf"` on the
accepted audit distinguishes it). If rendering is disabled
(`EMAIL_BODY_PDF=false`), no Chromium binary is found, or the render
fails or exceeds a cap for any reason, the message falls straight
through to the plain-text strip instead (`htmlToText()` + `create
ReceiptFromText`, `detail.source: "body"`, `.txt` evidence) — an email is
never rejected because rendering broke. Only when even that text is too
short (< 40 non-whitespace characters) does the message get REJECTED.

**SMTP fallback (non-default).** When `SMTP_INBOUND_ENABLED=1`, the
worker also starts a self-hosted inbound SMTP listener (`startInboundSmtp`,
`src/inbound-smtp.ts`) on `SMTP_INBOUND_PORT` (default 2525) as a
documented fallback for non-O365 senders — the design decision in
`docs/architecture.md` Section 10 explains why polling, not an open port,
is the default. `AUTH` is disabled at the SMTP layer, and a size guard
caps buffered message bytes at `2 × MAX_UPLOAD_MB`; oversized messages are
audited (`"message too large"`) without parsing. Every other message goes
to `handleInboundEmail()` (`src/lib/email-inbound.ts`), which: gates on
the recipient address (`RECEIPTS_EMAIL_ADDRESS`, case-insensitive;
mismatch → `"wrong recipient"`); unless `INBOUND_EMAIL_ALLOW_UNAUTHENTICATED=1`
(default `0`, dev/test only) runs `evaluateInboundAuth()` — DMARC pass, OR
aligned DKIM pass, OR SPF pass with aligned envelope/header domains —
failing all three yields `"authentication failed"`, since there's no O365
anti-spoof filtering in front of this path the way there is for the
mailbox poller; then applies the same case-insensitive sender match
against `User.email` (`"unknown sender"` on a miss) — or, since Plan 21,
against a **verified** alternate address on `UserEmail`
(`findUserByInboundAddress()` in `src/lib/user-emails.ts`, shared by both
paths). Pending alternates never match. The accepted-audit's `detail.from`
still records the actual sender address (the personal one), so provenance
is preserved. A successful message
runs through the identical `processInboundAttachments()` used by the
poller, landing on the same `createReceiptFromUpload(...,
ReceiptSource.EMAIL)` pipeline and downstream scan/notification jobs.
Every rejection is audited (`inbound_email.rejected`), but the SMTP
layer always ACKs regardless of outcome — no bounces, to avoid
backscatter to spoofed senders — and there's no `InboundEmail` dedupe row
for this path, since a direct SMTP delivery doesn't carry the
retry/duplicate-delivery risk a polled mailbox does.

## 4. Scan & enrich

Every intake path (Flows 1–3) converges here: a worker turns a stored
image/PDF into structured receipt data — merchant, tax lines, a category
guess — and, for non-CAD receipts, a home-currency conversion.

```mermaid
sequenceDiagram
    participant Worker as processScanJob
    participant Claude as Anthropic API
    participant DB as Postgres
    participant FxQueue as fetch-fx-rate queue
    participant FxProvider as FX Provider

    Worker->>Claude: messages.parse (image + schema, effort=low)
    alt stop_reason = refusal
        Claude-->>Worker: refusal
        Worker->>Worker: throw ScanRefusedError
    else output fails schema validation
        Worker->>Claude: retry once, with feedback message
    end
    Claude-->>Worker: structured extraction (or still-invalid -> throw)
    Worker->>DB: one $transaction: taxes, line items, scanStatus = SCANNED
    Worker->>Worker: taxSanityWarnings(), isReclaimable() per tax line
    alt currency != CAD
        Worker->>FxQueue: enqueueFetchFxRate(receiptId)
        FxQueue->>FxProvider: getCadRate(purchaseDate, currency) [cache miss]
        FxProvider-->>FxQueue: rate
        FxQueue->>DB: set fxRate, homeAmount, ReceiptTax.homeAmount
    end
    alt scan throws (refusal, exhausted retry, transport error)
        Worker->>DB: scanStatus = FAILED, scanError = message
    end
```

1. `processScanJob` (`src/jobs/scan-receipt.ts`) loads the receipt; if
   it's already `ScanStatus.SCANNED` it returns immediately — a BullMQ
   retry or duplicate job must never overwrite a completed manual entry
   or an earlier successful scan.
2. `processScanJob` loads the active categories
   (`db.category.findMany({ where: { active: true } })`) and hands them
   to `scanReceiptFile` (`src/lib/scan/scanner.ts`), which builds the
   prompt (`buildScanPrompt`,
   `src/lib/scan/prompt.ts`) and calls `anthropic.messages.parse()`
   with the receipt image/PDF plus `output_config: { effort: "low",
   format: zodOutputFormat(extractionSchema) }` against
   `CLAUDE_SCAN_MODEL` (default `claude-opus-5`). `extractionSchema`
   (`src/lib/scan/schema.ts`) covers merchant, merchantNormalized,
   purchaseDate, jurisdiction, currency, total, line items, and taxes
   (`type` one of `GST`, `HST`, `PST`, `QST`, `US_SALES_TAX`, `VAT`,
   `OTHER`), plus a `suggestedCategoryName`.
3. `stop_reason === "refusal"` throws a dedicated `ScanRefusedError`
   rather than being treated as a parse failure.
4. Retry-with-feedback: an output that doesn't parse against the schema
   triggers exactly one more attempt with an explicit message describing
   the mismatch and instructing the model to follow the schema exactly,
   using `null` for unknown fields; a second failure throws `"scan
   produced no schema-valid output after retry"`. This retry lives
   inside `scanReceiptFile`, independent of and prior to the outer
   `scan-receipt` queue's own transport-level `attempts: 3` retry.
5. On success, one `$transaction` deletes any prior `ReceiptLineItem`/
   `ReceiptTax` rows (a retry replaces, not appends) and updates the
   receipt: merchant, merchantNormalized, purchaseDate, jurisdiction,
   currency, total from the extraction; `suggestedCategoryId` and
   `categoryId` both set from a case-insensitive match of
   `suggestedCategoryName` against active categories, pre-filling the
   final category with the guess; `scanStatus: SCANNED, scanError:
   null`.
6. `taxSanityWarnings()` (`src/lib/tax.ts`) runs only for Canadian
   jurisdictions: it computes the expected tax by province/territory
   (HST provinces, PST provinces, QC as GST+QST, AB/territories as
   GST-only), flags any tax amount off by more than `max(15% of
   expected, $0.25)`, plus "not expected"/"missing expected" cases, and
   stores the result as `Receipt.taxWarnings` JSON.
7. `isReclaimable()` sets each `ReceiptTax.reclaimable`: `GST`/`HST` are
   always reclaimable; `QST` only if the `qcRegistered` `AppSetting` is
   `"true"`; everything else is not.
8. `homeAmount` is set inline to `total` when `currency === "CAD"`;
   otherwise it stays `null`, and — as a best-effort side effect kept
   deliberately outside the transaction's try/catch, so a Redis hiccup
   here can never flip a just-committed `SCANNED` receipt back to
   `FAILED` — `enqueueFetchFxRate(receiptId)` pushes a job onto
   `fetch-fx-rate` (`attempts: 5`, 30000ms exponential backoff).
9. Any scan failure (refusal, exhausted retry, or a transport error) is
   caught: `scanStatus: FAILED, scanError: <message>` is persisted on
   every attempt, then the error is rethrown so BullMQ counts it (up to
   3 attempts, 5s exponential backoff). Only on the **final** attempt,
   and only for `SMS`/`EMAIL` sources, is a `send-notification` job
   enqueued — a transient failure BullMQ is about to retry must not fire
   the "couldn't read it" text moments before a later retry succeeds. A
   later successful retry flips `FAILED` back to `SCANNED`. The success
   path enqueues the same `send-notification` job after the transaction
   commits (`src/jobs/scan-receipt.ts:107`) — that is the confirmation
   text/email a texting or emailing user receives.
10. `applyFxToReceipt` (`src/lib/fx/index.ts`, run by
    `src/jobs/fetch-fx-rate.ts`) no-ops if currency is missing/`CAD`, if
    `fxManual` is already `true` (a manual override wins permanently —
    see below), or if `purchaseDate`/`total` are still missing.
    Otherwise it looks up `FxRate` by `(purchaseDate, currency, "CAD")`;
    a cache miss calls the active provider (`FX_PROVIDER`:
    `freecurrencyapi` default, `xe`, `oanda`) and upserts the cache row.
    A second `$transaction` sets `fxRate`, `fxRateDate = purchaseDate`,
    `fxProvider`, `homeAmount`, and every `ReceiptTax.homeAmount`.
11. **Manual override.** Editing a receipt with `patch.fxRate` set
    (`updateReceipt`, `src/lib/receipts.ts`, via `PATCH
    /api/receipts/[id]`) validates the rate is positive and the receipt
    is non-CAD, sets `fxRate`, `fxManual: true`, `fxProvider: "manual"`,
    recomputes `homeAmount` for the receipt and every tax row directly
    (no queue involved), and audits `fx.manual_override` with the
    old/new rate in the same transaction as `receipt.edit`. A later edit
    that changes an FX-relevant field while `fxManual` stays `true` and
    no new rate is supplied re-applies the stored manual rate rather
    than reverting to auto-FX; only switching `currency` back to `CAD`
    clears `fxManual`. If an FX-relevant field changes with `fxManual`
    still `false` and no rate supplied, `enqueueFetchFxRate` runs again
    post-transaction and `homeAmount` is nulled in the meantime.

## 5. Report lifecycle

A report bundles receipts for approval. Submission and decision are each
guarded by an atomic conditional status flip so two concurrent actions
(a double-submit, or two managers deciding at once) can't both succeed.

```mermaid
sequenceDiagram
    participant Employee
    participant API as Reports API
    participant Lib as reports.ts / approvals.ts
    participant DB as Postgres
    participant EmailQueue as send-email queue
    participant Manager

    Employee->>API: POST /api/reports (create draft)
    API->>Lib: createReport
    Lib->>DB: ExpenseReport status = DRAFT
    Employee->>API: PATCH .../receipts (attach receipts)
    Employee->>API: POST .../submit
    API->>Lib: submitReport
    Lib->>DB: assertReceiptsSubmittable (reason, SCANNED, FX resolved)
    Lib->>DB: updateMany WHERE status=DRAFT -> SUBMITTED [atomic guard]
    Lib->>EmailQueue: enqueueSendEmail("report-submitted")
    EmailQueue->>Manager: report-submitted email
    Manager->>API: POST .../decide {APPROVED|REJECTED, comment?}
    API->>Lib: decideReport
    Lib->>DB: updateMany WHERE status=SUBMITTED -> decided [atomic guard]
    Lib->>EmailQueue: enqueueSendEmail("report-decided")
    EmailQueue->>Employee: report-decided email
    alt status REJECTED
        Employee->>API: POST .../reopen -> status = DRAFT
    end
```

1. `POST /api/reports` → `createReport` (`src/lib/reports.ts`) creates an
   `ExpenseReport{status: DRAFT}` and audits `report.create`.
2. `PATCH /api/reports/[id]/receipts` → `setReportReceipts` attaches or
   detaches receipts — the only attach/detach mechanism; there's no
   separate trip-attach endpoint. `Receipt.reason` is, per its schema
   comment, "required at submit time, not at intake" — a receipt can be
   added to a draft without a reason; the requirement is enforced at
   submit. **Trips as envelopes (Plan 22):** the draft report's builder
   (`ReportDetail.tsx`) offers the owner's unfiled `SCANNED` receipts two
   ways — grouped by trip, where one "Add trip" click files every
   receipt in that group via a single `{add: [...ids]}` POST to this
   same endpoint, or individually via per-receipt checkboxes for
   receipts with no trip (or a trip outside the owner's own list —
   defended against in the UI. This can still occur for pre-Plan-22
   rows: a receipt tagged before trips became owner-scoped can point at
   a trip that isn't in its current owner's list, which is exactly why
   the builder routes it to the "Unassigned receipts" tier instead of a
   trip row). Once filed, the report and approver detail pages
   group receipts by their own `tripId` (labels can collide across
   email domains; ids can't), with the `tripLabel` computed at render
   time only for the group heading (label-asc, each group subtotaled,
   "No trip" last) — never by a
   report-level trip, because there is no such thing:
   `ExpenseReport.tripId` was removed (Plan 22), so a report itself
   doesn't carry a trip, only its receipts do.
3. `POST /api/reports/[id]/submit` → `submitReport(actorId, reportId)`
   runs `assertReceiptsSubmittable` **twice**: once against the
   initially read receipts, and again against a fresh
   `tx.receipt.findMany` read taken immediately before the status flip,
   to catch a concurrent receipt edit landing between the two reads. It
   requires: at least one receipt (`"at least one receipt is required to
   submit a report"`); every receipt `scanStatus === SCANNED` (`"one or
   more receipts are still being scanned or not scanned"`); every
   receipt has a non-empty `reason` (`"every receipt needs a reason
   before you can submit"`); and every non-CAD receipt has a resolved
   `homeAmount` (`"receipt {merchant} is awaiting its exchange rate —
   try again shortly"` if FX hasn't settled — see Flow 4).
4. Approver resolution: `resolveApprovers` (`src/lib/approvals.ts`)
   returns the owner's manager, or — for a manager-less owner — every
   `FINANCE` user; it never throws. `submitReport` itself checks the
   result and throws `"no approver could be found for this report"`
   when the list is empty.
5. **Atomic flip:** `tx.expenseReport.updateMany({ where: { id,
   status: DRAFT }, data: { status: SUBMITTED, submittedAt: new Date()
   } })`; if `count !== 1`, throws `"locked: this report has been
   submitted"` — whichever concurrent submit commits first wins, the
   loser's `updateMany` simply matches zero rows.
6. After commit, `enqueueSendEmail("report-submitted", reportId)` pushes
   onto `send-email` (`attempts: 5`, 30000ms backoff); `src/jobs/
   send-email.ts` renders `reportSubmittedEmail` and sends it via
   SMTP2Go to the resolved approver(s). A queue-enqueue failure here is
   best-effort: caught, logged, and audited as `email.failed` — the
   already-committed `SUBMITTED` status is **not** rolled back. If the
   approver set has changed by the time the job actually runs (e.g. the
   manager was reassigned), the job itself throws `"no approvers
   resolvable at send time"`, and on its final attempt writes the same
   `email.failed` audit entry.
7. `POST /api/reports/[id]/decide` → `decideReport(actor, reportId,
   {decision, comment})` (`src/lib/approvals.ts`). `canDecide` blocks
   self-decide (the owner can never decide their own report, even a
   manager-less FINANCE user who resolves as their own approver) and
   requires `status === SUBMITTED`. Rejecting requires a non-empty
   `comment` (`"a comment is required to reject a report"`); approving
   leaves it optional.
8. **Atomic flip:** `tx.expenseReport.updateMany({ where: { id,
   status: SUBMITTED }, data: { status: APPROVED|REJECTED, decidedAt:
   new Date(), approverComment: comment ?? null } })`; `count !== 1`
   throws `"not allowed: this report has already been decided"` — the
   same lost-race pattern as submit, guarding against a double-decide.
9. `enqueueSendEmail("report-decided", reportId)` renders
   `reportDecidedEmail` and sends it to the report owner, with the same
   best-effort/`email.failed` handling as step 6.
10. `POST /api/reports/[id]/reopen` → `reopenReport(actorId, reportId)`:
    owner-only, allowed only from `status === REJECTED` (`"only rejected
    reports can be reopened"`) — a single-owner action with no
    concurrent-writer race to guard against, so this is a plain read-check
    plus `update`, not an atomic `updateMany`. It flips `status` back to
    `DRAFT` and audits `report.reopen`; `submittedAt`, `decidedAt`, and
    `approverComment` are **not** cleared — they remain visible as the
    prior cycle's history until the next submit/decide overwrites them.

**Configurable approval rules (Plan 12).** Finance can turn on two
independent, off-by-default rules from `/finance/rules`, both stored as
`AppSetting` rows read fresh on every relevant call (no caching): an
**auto-approve threshold** and a **stale-approval escalation**. With both
unset, the flow above is unchanged. With `autoApproveThresholdCad` set,
step 3's atomic flip compares the fresh receipts' summed CAD total
(`receiptCadAmount`, rounded) against the threshold *inside the same
transaction* as the DRAFT→SUBMITTED flip; a total at or under the
threshold flips straight to `APPROVED` instead, in the same `updateMany`,
setting `decidedAt` and `approverComment: "Auto-approved by policy (≤
$threshold)"`. A second audit entry, `report.auto_approved`
(`actorId: null`, `detail: {thresholdCad, totalCad}`), is written
alongside `report.submit`; because no approver was ever in the loop, the
post-transaction email step skips `report-submitted` and instead enqueues
`report-decided` straight to the submitter. Audit surfaces that show "who
approved this" (`audit-view.ts`'s `approverNamesByReport`, and the
archive CSV's approver column) render `report.auto_approved` as the fixed
string `"Automatic (policy)"` rather than a person's name or a blank. With
`escalationDays` set, step 7's `canDecide` gains a second, additive path:
any non-owner `FINANCE` user (not just the resolved approver) may decide a
still-`SUBMITTED` report once `submittedAt` is at least that many days in
the past — the manager's own decide rights are untouched either way, and
self-decide stays excluded. `listPendingApprovals` includes these
escalated reports in every `FINANCE` user's own queue (a manager's queue
is never affected by this rule), and the approvals list marks them with a
"waiting *N*d" badge so Finance can tell an escalated row from one they
were directly assigned.

**Dual approval (Plan 14).** A third off-by-default rule,
`dualApproveThresholdCad`: an APPROVED decision on a report whose CAD
total strictly exceeds it becomes a two-stage flow. `decideReport`
evaluates the threshold inside its transaction; the qualifying first
"Approve" stamps `firstApprovedById/At` (conditional `updateMany` on
`firstApprovedById: null` — a concurrent first approval loses with
/already/), leaves the report `SUBMITTED`, audits `report.first_approve`,
and emails the resolved *second* approvers (`report-first-approved`).
Second approvers (`resolveSecondApprovers`) are the owner's manager's
manager, or every `FINANCE` user when there is no grand-manager — always
excluding the owner and the first approver, so no one person can approve
twice. Their approval is the normal final flip (`report.approve` +
decided email). Rejection at either stage rejects outright; reopening a
rejected report clears the first-approval fields. `setSetting` enforces
`dualApproveThresholdCad` strictly greater than `autoApproveThresholdCad`
whenever both are set, so the auto-approve and dual-approve bands can
never overlap. Pending-second rows carry an "awaiting 2nd approval" badge
in approvals lists, and the second approver gets the same report/receipt
read access as a direct approver (`getReportForUser` +
`canAccessReceiptAsApprover`) scoped to the pending window.

**Report deletion (Plan 14).** The owner — and only the owner — can
delete any of their reports that is not `APPROVED` (`deleteReport`,
`DELETE /api/reports/[id]`): receipts detach back to the unfiled queue
(never destroyed), the deletion is audited as `report.delete`
`{status, receiptCount, name}` before the row is removed, and the delete
itself is a conditional `deleteMany` on id + owner + non-approved status,
so a delete racing a concurrent approval loses with /locked/ (409) and
rolls back entirely. Missing-vs-not-yours are indistinguishable ("not
found", 404). `APPROVED` reports remain permanent for everyone.

## 6. Accounting export & payment

Finance periodically exports approved reports to an accounting system as a
downloadable file, then marks them paid once the bank run completes.
Export is a **pluggable adapter model** — Sage Intacct, a configurable CSV
engine (with QuickBooks/Xero/NetSuite/custom-CSV presets), or any future
target, all dispatched through one route by whichever target is currently
active. Sage Intacct is the default target and the most fully-worked
example (its own bespoke CSV shape, BILL_NO sequencing, tax-detail
mapping), so it's the worked example below — see
[`docs/accounting-export.md`](./accounting-export.md) for the full adapter
reference, the generic-CSV engine, and the other targets. Both the export
stamp and the paid flag are atomic conditional updates guarding against
concurrent double-export/double-pay.

```mermaid
sequenceDiagram
    participant Finance
    participant API as Accounting-export + Paid API
    participant Lib as export adapter (sage.ts for Sage) / payments.ts
    participant DB as Postgres
    participant Ext as Accounting system (offline import)

    Finance->>API: GET /api/finance/accounting-export (APPROVED, exportedAt=null)
    API->>DB: list exportable reports
    Finance->>API: POST /api/finance/accounting-export {reportIds}
    API->>Lib: activeAdapter(settings).build(reportIds, ctx)
    Lib->>DB: updateMany WHERE exportedAt=null -> stamp [atomic]
    Lib->>DB: (Sage only) assign BILL_NO (template + next seq for today) [atomic]
    Lib-->>Finance: file download (CSV)
    Finance->>Ext: import file (offline, out-of-band)
    Finance->>API: PATCH /api/finance/reports/[id]/paid
    API->>Lib: setReportPaid
    Lib->>DB: updateMany WHERE APPROVED AND exported AND paidAt=null [atomic]
    Lib->>DB: AuditLog report.paid
```

1. `GET /api/finance/accounting-export`
   (`src/app/api/finance/accounting-export/route.ts`) lists reports by
   `exportedAt` (formerly `sageExportedAt`) — exportable (`status:
   APPROVED, exportedAt: null`) vs. already-exported, regardless of which
   target is active. Note: this route is distinct from `GET
   /api/finance/export`, which is the unrelated general finance
   receipt-level CSV export (16 columns, driven by `parseFinanceFilters`)
   covered in Flow 7 — don't conflate the two. (`/api/finance/sage` and
   `/finance/sage` still work as thin back-compat shims/redirects to the
   current route and page.)
2. Finance picks the active target on `/finance/export`
   (`ExportView.tsx`, `POST /api/finance/export-target`), selects reports,
   and `POST /api/finance/accounting-export` resolves the active adapter
   (`resolveAdapter`/`activeAdapter`, `src/lib/export/registry.ts`) and
   calls its `build(reportIds, { settings, config, actorId, reexport })`.
   For Sage Intacct, that adapter wraps `buildSageExport(reportIds,
   {reexport, actorId})` (`src/lib/sage.ts`), which throws
   (message-matched by the route/UI): `/not approved/` if any id is
   missing or not `APPROVED`; `/cannot export your own report/` if the
   acting FINANCE/ADMIN user owns one of the reports (self-dealing guard);
   `/already exported/` on a pre-check hit for a non-reexport request;
   `/missing sage code/` if a filed receipt's category has no `glCode`
   (the error text itself still says "sage code" — a holdover from before
   the field was renamed); `/inactive entity/` if any receipt's entity is
   inactive or missing its code (the error names the entity); `/tax
   exceeds/` (Plan 18) if any receipt's CAD tax total exceeds its own CAD
   amount — net `AMOUNT` would go negative, always a data-entry error,
   named by merchant + report; `/sage tax detail/` (Plan 18) if any line
   is taxed and the taxable tax-detail name isn't configured (the "Export
   settings" card, surfaced on both Admin → Sage dimensions and Finance →
   Export settings — see `docs/accounting-export.md`). All checks run
   before any row is built or stamped, so a blocked export never produces
   a partial file. `LOCATION_ID` and `DEPT_ID` are per-line dimensions,
   not global settings (below). `ExportView.tsx` also shows each report's
   distinct entity codes as a chip (a "mixed" amber chip when receipts
   span more than one) and links the report name to `/reports/[id]`, so
   finance can reassign a receipt before exporting without leaving the
   export screen. The generic-CSV targets (QuickBooks/Xero/NetSuite/
   custom-CSV) instead build from the shared `loadExportRows` loader and a
   config-driven column mapper — see `docs/accounting-export.md` for that
   path; they don't share Sage's self-dealing/already-exported/tax
   validations.
3. **Atomic export stamp** (Sage; skipped entirely when `reexport: true`):
   `tx.expenseReport.updateMany({ where: { id: {in: reportIds},
   exportedAt: null }, data: { exportedAt: new Date() } })`; if
   `count !== reportIds.length`, throws `"report(s) already exported:
   lost the race to a concurrent export"`. (The generic-CSV adapter uses a
   looser, no-throw version of the same idempotent stamp — see
   `docs/accounting-export.md` Section 7.)
4. **BILL_NO (Sage only; Plan 20, revised mid-flight to be
   finance-customizable)** is assigned once per report, immediately after
   the stamp guard succeeds and only for reports that don't already have
   one — a report that loses the stamp race is never assigned a sequence
   slot. The number is rendered from a template, `billNoTemplate`
   (stored in `exportConfig["sage-intacct"]`; Admin → Sage dimensions and
   Finance → Export settings both surface the same "Export settings"
   card, saving through `POST /api/finance/rules`), with two tokens:
   `{YYYYMMDD}` (the UTC export day) and `{SEQ}` (that day's zero-padded,
   3-digit, 0-based sequence number). The default, used whenever the
   setting is unset, is `{YYYYMMDD}-{SEQ}-EXP` — e.g. the first bill
   exported on 2026-08-11 is `20260811-000-EXP`. Validation (the Sage
   adapter's `validateConfig`, `src/lib/export/adapters/sage-intacct.ts`)
   requires `{SEQ}` to be present, restricts any literal text outside the
   tokens to `A-Za-z0-9._/-` and space, caps the rendered length at 40
   characters, and rejects unknown `{...}` tokens — every validation
   error matches `/template/`. The sequence itself is stored structurally,
   not parsed back out of the rendered string (a template change would
   make that ambiguous): each report gets `sageBillDate` (the UTC
   `YYYYMMDD` at assignment) and `sageBillSeq` (that day's sequence,
   starting at 0), and the next report's seq is `max(sageBillSeq) + 1`
   across all reports sharing today's `sageBillDate`. Changing the
   template mid-day continues the day's sequence unbroken — it only
   changes how future numbers render, not the counter. Once assigned,
   `sageBillNo` is **immutable**: a reexport reuses the stored value
   verbatim, even if the template has since changed, because Sage merges
   bills on a `BILL_NO` collision and a re-rendered value could silently
   merge into the wrong bill. A report exported before this column
   existed gets its `sageBillDate`/`sageBillSeq`/`sageBillNo` assigned
   lazily, on its next re-download ("backfill-on-touch"). Both
   `sageBillNo` (`@unique`) and `(sageBillDate, sageBillSeq)`
   (`@@unique`) are enforced at the DB level as independent race
   backstops; if a concurrent export wins one of those uniqueness
   races, `buildSageExport` retries the *entire* transaction exactly
   once (safe because a rolled-back transaction already undid the
   stamp and any partial assignments), then surfaces an error matching
   `/bill number/` if the retry also loses.
5. Per-line Sage dimensions (Plan 13): each CSV line's `LOCATION_ID` is
   the receipt's entity code (`Entity` — a single generic default
   entity is seeded and stamped at intake; operators add their real
   entities via Admin → Sage dimensions) and
   `DEPT_ID` is the receipt *owner's* department code
   (`User.departmentId` → `Department`), rendered as an empty string
   when the owner has none — Sage treats it as optional, so a missing
   department never blocks an export. The Sage adapter's `configSchema`
   also lists `locationId`/`deptId` fields, but they're reserved/inert —
   shown disabled in the settings UI — for a future global fallback; the
   per-receipt/per-owner values above are what actually export today.
   Finance/admin can move any receipt to another entity regardless of
   status via the entity control on the report page (`PATCH
   /api/receipts/[id]/entity` → `reassignReceiptEntity`,
   `src/lib/reassign-entity.ts`): owner and approver are excluded (entity
   is a finance dimension), the flip is an atomic conditional `updateMany`
   on the current entity, and the `receipt.reassign_entity` audit row
   records from/to plus a `postExport` flag so re-dimensioning after an
   export is visible. Entities and departments themselves are managed in
   Admin → Sage dimensions (Flow 9 covers roles; `src/lib/dimensions.ts`
   enforces the exactly-one-default-entity invariant server-side); the
   same `entity.code`/`department.code` values also feed the generic-CSV
   targets' optional `entity`/`department` columns.
6. `toCsv(rows, SAGE_COLUMNS)` renders the file against `SAGE_HEADER`
   (`src/lib/sage.ts`) — confirmed exactly **56 columns**, sourced from
   the Sage Intacct AP Expense Import template. Finance downloads the
   CSV and imports it into Sage out-of-band; there's no live API call to
   Sage. A `reexport: true` run skips the stamp+guard (repeatable, since
   it never mutates `exportedAt`) and audits `report.sage_reexport`
   instead of `report.sage_export`.
7. **Tax columns (Plan 18)** — user: "in the export there's no tax?
   That's the issue." Every line now carries a full tax trio instead of
   three blank columns: `TAX_LINE_NO` is always `"1"` (one line per
   receipt line, even for a multi-component GST+PST receipt — the CAD
   amounts are summed via `receiptTaxCadTotal`, from `finance.ts`, into
   a single `TAX_AMOUNT`); `TAX_DETAILID` is the configured *taxable*
   Sage tax detail name when `TAX_AMOUNT > 0`, else the configured (or
   `"GST Exempt Purchase"`-default) *exempt* name. `AMOUNT` switched
   from gross to **net** (`round2(receiptCadAmount − taxCadTotal)`) — a
   tip is not tax and stays in the net amount. The two names are
   `taxDetailTaxable`/`taxDetailExempt` (formerly the standalone
   `sageTaxDetailTaxable`/`sageTaxDetailExempt` `AppSetting` keys; now
   fields inside `exportConfig["sage-intacct"]`) configured on Admin →
   Sage dimensions' or Finance → Export settings' "Export settings" card
   — the exempt name is optional (defaults), the taxable name is required
   as soon as any line is actually taxed (see the `/sage tax detail/`
   error above); an all-exempt export never needs it.
8. `PATCH /api/finance/reports/[id]/paid` → `setReportPaid(actor.id, id,
   paid)` (`src/lib/payments.ts`). Marking paid: `tx.expenseReport.
   updateMany({ where: { id, status: APPROVED, exportedAt: {not:
   null}, paidAt: null }, data: { paidAt: new Date(), paidById: actorId
   } })`; `count !== 1` throws an eligibility error — this single WHERE
   guard collapses "not approved," "not yet exported," and "already
   paid" into one message, and also serves as the double-pay race guard.
   Unmarking paid is the mirror: `where: { id, paidAt: {not: null} },
   data: { paidAt: null, paidById: null }`. This applies regardless of
   which target a report was exported to.
9. Both directions audit in the same transaction: `report.paid` /
   `report.unpaid`.

## 7. Finance analytics

Every finance reporting endpoint shares one bounded-window contract so no
query can silently become unbounded, plus one deliberate exception: money
still owed never disappears just because the selected window narrowed.

```mermaid
sequenceDiagram
    participant FinanceUser as Finance user
    participant API as Finance API routes
    participant Lib as parseFinanceFilters / finance.ts / person.ts
    participant DB as Postgres

    FinanceUser->>API: GET /api/finance/summary?from&to
    API->>Lib: parseFinanceFilters (YTD default, one-sided default, clamp)
    alt resolved span > 366 days
        Lib-->>API: 400 "range too large: spans N days, max is 366"
    else
        Lib->>DB: spendSummary / spendByCategory / spendTrend
        DB-->>API: aggregates
        API-->>FinanceUser: dashboard JSON
    end
    FinanceUser->>API: GET /api/finance/people/[id] (drill-down)
    API->>Lib: getPersonOverview
    Lib->>DB: unpaidReports (APPROVED, paidAt=null - no date filter)
    Lib->>DB: paidReports (bounded to filters' decidedAt range)
    Lib-->>FinanceUser: owed (all-time) + paid (windowed) + category spend
```

1. `parseFinanceFilters` (`src/lib/finance-query.ts`) is shared by every
   finance route (`/api/finance/summary`, `/receipts`, `/export`,
   `/people/[id]`). Every branch leaves both `from` and `to` set: if both
   are absent, it defaults to year-to-date (`from = Jan 1 of the current
   UTC year`, `to = today`, computed per-request so it rolls forward
   across a deploy that outlives a year boundary); if only `to` is
   given, `from` defaults to Jan 1 (UTC) of `to`'s year; if only `from`
   is given, `to` defaults to today (UTC) — this is the one-sided
   defaulting the brief calls out, and it's deliberate: "an old `from`
   with no `to` can't sneak in an effectively-unbounded query" by
   defaulting `to` to today rather than leaving it open. Whichever
   branch resolves the window, `rangeSpanDays(from, to)` is then checked
   against `MAX_RANGE_DAYS = 366`; exceeding it is a hard **400** with
   `rangeTooLargeMessage`, not a silent truncation — the "clamp" is a
   rejection, not a resize.
2. `GET /api/finance/summary` → `spendSummary`/`spendByCategory`/
   `spendByMerchant`/`spendTrend` (`src/lib/finance.ts`), consumed by
   `FinanceDashboard.tsx`. `buildWhere` (`finance.ts`) filters on
   `purchaseDate` when set, falling back to `createdAt` when it isn't
   (`OR: [{purchaseDate: {not:null,...range}}, {purchaseDate:null,
   createdAt: range}]`), and defaults report status to `[SUBMITTED,
   APPROVED]` unless narrowed. `spendTrend`'s trailing 12-month window
   is anchored on `filters.to` (or now) independent of `filters.from`.
3. `GET /api/finance/receipts` → `listReceiptsForFinance(filters, 500)`
   backs the query screen (`QueryScreen.tsx`), capped at 500 rows.
   Filters include entity (`entityId`, matched on the receipt) and
   department (`departmentId`, matched through the receipt's owner),
   with matching Entity/Department result and CSV columns. `GET
   /api/finance/export` calls the same function **unbounded** (no row
   cap) so the downloaded CSV's total always matches the dashboard's
   unbounded aggregates, then renders it via `src/lib/csv.ts`.
4. `GET /api/finance/people/[id]` → `getPersonOverview(userId, filters)`
   (`src/lib/person.ts`) returns `null` (→ 404, existence-hiding) for an
   unknown id. **Unpaid-ignores-range:** its `unpaidReports` query —
   `where: { ownerId, status: APPROVED, paidAt: null }` — carries **no
   date filter at all**, per the function's own doc comment: "money
   owed is owed regardless of the reporting window, so narrowing the
   window must never make an outstanding balance disappear from view."
   By contrast, `paidReports` conditionally applies a `decidedAt` range
   from `filters` (only when `from`/`to` are present), and
   `spendByCategory` is fully range-bound like every other aggregate.
5. Every date input is validated as a real calendar date, not just
   `YYYY-MM-DD` shape: `parseIsoDate` round-trips the parsed date back
   to a string and compares, since `new Date(...)` silently rolls an
   invalid date like `2031-02-30` forward instead of rejecting it — a
   mismatch is a 400, not a silently shifted window.
6. **Self-scoped variant (Plan 19, user: "there is value in showing a
   regular user the reports and graphs of their individual expenses").**
   `GET /api/me/summary` (`src/app/api/me/summary/route.ts`) is the same
   `spendSummary`/`spendByCategory`/`spendByMerchant`/`spendTrend` calls
   and the same `parseFinanceFilters` window contract as above, but
   `personId` is FORCED to the caller's own session id — never read from
   the query string. Unlike every finance route, `personId` (and
   `entityId`/`departmentId`/`tripId`/`categoryId`/`jurisdiction`)
   appearing in the query string is a hard **400**, not a silently
   ignored/overridden param, so a crafted request can't be mistaken for
   a supported filter. Every role can call it — `/me` (nav: "My spend")
   is visible to every signed-in user, mirroring Expenses/Reports' own
   access list. Two additions beyond the finance dashboard's shape: an
   `unfiled` count+CAD-total (the caller's own receipts with no report,
   or a `DRAFT`/`REJECTED` one, within the same window — a separate
   bounded query, since `buildWhere` forces `SUBMITTED`/`APPROVED`) and
   `recentReceipts` (the caller's last 10 receipts by
   purchase-date-else-created-at, unwindowed, linking straight to
   `/receipts/[id]` — the owner always has access there).

## 8. Archive & audit

Finance/Admin can generate an immutable, versioned yearly archive bundle
for offline retention; AUDITOR sees the same year's decided reports
in-app, read-only, without ever downloading a bundle or seeing banking
data.

```mermaid
sequenceDiagram
    participant FinanceUser as Finance/Admin
    participant API as Archives API
    participant Lib as archive.ts
    participant Queue as build-archive queue
    participant Worker as buildArchiveBundle
    participant DB as Postgres

    FinanceUser->>API: POST /api/finance/archives {year}
    API->>Lib: requestArchive(actorId, year)
    Lib->>DB: insert ArchiveBundle {year, version=max+1, status=PENDING} [tx]
    Lib->>Queue: enqueueBuildArchive(bundle.id)  (after commit)
    Queue->>Worker: build-archive job (attempts 2, 30s backoff)
    Worker->>DB: status = BUILDING
    Worker->>DB: reports/receipts/audit-log for the year (decidedAt range)
    Worker->>Worker: zip: reports/receipts/audit-log/itc-summary CSVs, images/*, manifest.json
    alt build succeeds
        Worker->>DB: status = READY, path, sizeBytes, manifestSha256
    else build throws
        Worker->>DB: status = FAILED
    end
    FinanceUser->>API: GET /api/finance/archives/[id]/download
    API-->>FinanceUser: stream zip (only if READY, else 404)
```

1. `POST /api/finance/archives` (FINANCE/ADMIN) → `requestArchive(actorId,
   year)` (`src/lib/archive.ts`): in a `$transaction`, finds the current
   max `version` for that year and inserts `version = latest + 1,
   status: PENDING`, retrying up to 5 times on a `[year,version]` unique
   race, plus a `archive.generate` audit row. Only after commit does it
   call `enqueueBuildArchive(bundle.id)` (`build-archive` queue,
   `attempts: 2`, 30000ms backoff — kept low because a hard failure
   "won't self-heal," per `src/lib/queue.ts`'s comment). This is the
   "regenerating a year never overwrites a prior version" guarantee
   from the `ArchiveBundle` schema comment.
2. `buildArchiveBundle(bundleId)` (`src/jobs/build-archive.ts` →
   `src/lib/archive.ts`) immediately sets `status: BUILDING`. Its year
   scope is `decidedAt` within `[Jan 1 00:00 UTC, Dec 31 23:59:59.999
   UTC]`, and reports with `status IN (APPROVED, REJECTED)` — both,
   since audit wants the full decided history, not just what got paid.
3. The zip contains `reports.csv`, `receipts.csv`, `audit-log.csv` (that
   year's entire `AuditLog` trail by `createdAt`, not just report-scoped
   entries), `itc-summary.csv`, `images/<receiptId>.<ext>` for every
   receipt whose file still exists on disk (a missing file is skipped
   and counted in `manifest.missingImages`, not a build failure), and
   `manifest.json` (`{year, version, generatedAt, counts, missingImages,
   files: {name: {sha256, bytes}}}` — one SHA-256 per file). The
   `manifestSha256` stored on the `ArchiveBundle` row is the SHA-256 of
   the **manifest.json buffer itself**, matching its schema comment
   ("sha256 of the zip's manifest.json entry, for tamper evidence").
4. On success: `status: READY`, `path`, `sizeBytes`, `manifestSha256`,
   `completedAt`. On any throw (a zip write failure, for example):
   `status: FAILED`, `completedAt`, then the error is rethrown so BullMQ
   counts the attempt (up to 2).
5. **Point-in-time semantics.** A bundle is a one-shot snapshot: the
   build queries live DB state exactly once and freezes it into the zip
   — nothing about a `READY` bundle re-syncs later. A subsequent report
   status change, receipt edit, or additional archive request for the
   same year never mutates an existing bundle's file or manifest; it can
   only produce a new, higher `version` row.
6. `GET /api/finance/archives/[id]/download` (FINANCE/ADMIN only, via
   `requireRole`) 404s — never 403 — for an unknown id, a non-`READY`
   bundle, or a `READY` row whose file has gone missing on disk, and
   streams the file otherwise. **AUDITOR has no archive download
   access** — only FINANCE/ADMIN pass the role check.
7. **AUDITOR's in-app year view.** `GET /api/audit/year`
   (`requireRole("AUDITOR","FINANCE","ADMIN")`) defaults to the current
   UTC year and calls `getAuditYear(year)` (`src/lib/audit-view.ts`) —
   the same `decidedAt`-in-year, `status IN (APPROVED,REJECTED)` scope
   as the archive build — returning summary counts/totals plus report
   rows; `getAuditYearOptions` spans from the earliest decided report's
   year through the current one for the year picker.
   `getAuditReportDetail(reportId)` returns `null` (→ 404) unless the
   report is `APPROVED`/`REJECTED` — a `DRAFT`/`SUBMITTED` report is
   never reachable by an auditor. Receipt images go through `GET
   /api/receipts/[id]/image`, gated by `canAccessReceiptAsAuditor`
   (`src/lib/receipt-files.ts`): `false` unless the actor is `AUDITOR`
   **and** the receipt is filed on a report (`reportId` set) **and**
   that report has reached `APPROVED` or `REJECTED` — an unfiled or
   still-in-progress receipt 404s for an auditor even with a known or
   guessed receipt id. `audit-view.ts` builds every response shape from
   scratch specifically so no `BankingInfo` field can ever ride along —
   an auditor never sees banking data through this path.

## 9. Provisioning & roles

Users are never created through a public signup form — only by signing in
with any configured provider (Microsoft Entra ID, Google, a generic OIDC
provider, or email+password — see [docs/auth.md](./auth.md) for the full
provider matrix and access rules) against the deny-by-default access gate
described below, or, once created, through admin role management.

```mermaid
sequenceDiagram
    participant User
    participant IdP as Configured provider\n(Entra / Google / OIDC)
    participant Auth as Auth.js signIn/jwt callbacks
    participant Gate as isOAuthSignInAllowed
    participant Lib as resolveOrProvisionUser
    participant DB as Postgres

    User->>IdP: OAuth/OIDC login
    IdP-->>Auth: profile {sub, email, email_verified, name}
    Auth->>Gate: email + emailVerified
    Gate-->>Auth: allow only if verified AND\n(domain in ALLOWED_EMAIL_DOMAINS OR user exists)
    Auth->>Lib: resolveOrProvisionUser(email, provider, subject, name)
    alt AuthIdentity already linked
        Lib->>DB: update email / displayName if changed
    else email matches an existing/pre-provisioned User
        Lib->>DB: create AuthIdentity for this provider (managerId preserved)
    else no match at all
        Lib->>DB: create User + AuthIdentity (ADMIN if email in ADMIN_EMAILS, else EMPLOYEE)
    end
    DB-->>Auth: User row
    Auth-->>User: session (role re-read from DB on every request)
```

Email+password sign-in follows a separate path (`src/lib/auth/password-login.ts`,
verified against `User.passwordHash`) and doesn't go through the OAuth
access gate — see [docs/auth.md](./auth.md) for how a password account
gets its password in the first place (there's no signup form for that
either).

1. **Access gate.** `isOAuthSignInAllowed` (`src/lib/auth/access-gate.ts`)
   runs before any account is touched: the incoming email must be
   provider-verified (`email_verified === true`; Entra doesn't emit that
   claim, so a successfully-authenticated tenant account is treated as
   verified instead), **and** either its domain is in the comma-separated
   `ALLOWED_EMAIL_DOMAINS` env list (auto-provision) or a `User` row
   already exists for that exact email (the pre-provisioned/invite path).
   Anything else is rejected — redirected to `/login?error=AccessDenied`
   — before it ever reaches step 2.
2. `resolveOrProvisionUser(...)` (`src/lib/auth/provision.ts`) resolves a
   login in three steps, in order: by the `AuthIdentity` row
   (`provider` + `subject`, unique together) if already linked (updates
   `email`/`displayName` only); else by lowercased `email` — if that row
   exists (pre-provisioned, or already linked to a different provider),
   a new `AuthIdentity` is attached to it, leaving every other field
   (notably `managerId`) untouched — this is also how one person ends up
   with two sign-in methods on a single account rather than two separate
   users; else a fresh `User` + its first `AuthIdentity` are created with
   `role: isBootstrapAdmin(email) ? ADMIN : EMPLOYEE`, where
   `isBootstrapAdmin` checks the lowercased email against the
   comma-separated `ADMIN_EMAILS` env list. A concurrent first login
   racing the `create` (a `P2002` unique violation on `email`) doesn't
   throw — the loser looks up and links its `AuthIdentity` to the
   winner's row instead.
3. **Pre-provisioning.** `POST /api/admin/users` (ADMIN-only) →
   `createPreprovisionedUser(actorId, email, displayName?)`
   (`src/lib/admin-users.ts`) validates the email shape, rejects an
   existing address (`"a user with that email already exists"`), and
   creates a `User` row with no `AuthIdentity` and no `passwordHash` yet,
   auditing `user.preprovision`. Manager assignment is a separate step
   (below) — creation doesn't take a `managerId`. When that person
   eventually signs in (with any configured provider, or sets a password
   via the invite flow — [docs/auth.md](./auth.md)), step 2's second
   branch attaches their identity to this exact row, so any manager link
   set beforehand survives the first sign-in intact.
4. **Role/manager changes.** `PATCH /api/admin/users/[id]` →
   `updateUserAdmin(actorId, targetId, {role?, managerId?})`
   (`src/lib/admin-users.ts`): rejects self-management
   (`managerId === targetId`); **last-admin guard** — demoting a user
   away from `ADMIN` is blocked with `"cannot demote the last admin"`
   when `db.user.count({where:{role:"ADMIN"}}) <= 1` and the target is
   currently that admin; a manager reassignment is rejected if it would
   create a cycle (`hasCycle`) or point at a nonexistent user. The role
   and manager updates and a `user.admin_update` audit row (detail =
   the raw patch) commit in the same `$transaction`.
5. **Session role freshness.** Sessions use JWT storage, but role is
   never trusted from the token: the `session` callback in `src/auth.ts`
   re-reads `role` from the database on every session check, so an
   admin's promotion, demotion, or manager reassignment takes effect on
   the affected user's very next request, with no re-login required.
6. **Phone verification.** `PhoneVerification` rows back a short-lived
   SMS code flow (`src/lib/phone.ts`, driven from `PhoneVerification.tsx`
   via `/api/profile/phone`): a code is generated, sent by `sendSms()`,
   and expires after `CODE_EXPIRY_MINUTES = 10`
   (`"verification code expired"` past that). Each check increments
   `attempts`; exceeding `MAX_ATTEMPTS = 5` throws `"too many
   attempts"`. Success sets `User.phone` and `User.phoneVerifiedAt` —
   the same verified-phone gate Flow 2's SMS intake requires.
7. **Banking / void-cheque flow.** `POST /api/profile/banking/image`
   (`src/lib/banking.ts`) stores the cheque image
   (`storeChequeUpload`), clears any existing numbers on the
   `BankingInfo` row (`recordChequeUpload`), and best-effort scans it
   with Claude (`scanCheque`, `src/lib/scan/cheque.ts`) to suggest
   transit/institution/account numbers — a scan failure (refusal, model
   error, unreadable image) just falls back to manual entry client-side;
   the upload itself has already succeeded either way. Nothing is
   persisted from the scan directly: the user must confirm via `PUT
   /api/profile/banking` (`confirmBanking`), which is the **encryption
   boundary** — `encryptField()` (`src/lib/crypto.ts`, AES-256-GCM,
   `APP_ENCRYPTION_KEY`) runs here on `transitNumber`/
   `institutionNumber`/`accountNumber` before they ever reach Postgres,
   stored as an `iv:tag:ciphertext` base64 triple, and `confirmedAt` is
   stamped. Decryption (`decryptField()`) happens only in two places:
   the owner's own `GET` (their profile) and `GET
   /api/finance/banking` (`listBankingForFinance`, FINANCE/ADMIN only,
   via `canAccessBanking`) — plaintext numbers are never returned to
   anyone else, and the cheque image route (`GET
   /api/profile/banking/image`) applies the same `canAccessBanking`
   check, 404ing (never 403) on denial.

## 10. Branding & theming

Each customer's stack is white-labeled: an admin can override the logo,
favicon, login background, and brand colors, and every user picks a light/
dark/system theme independent of branding.

```mermaid
sequenceDiagram
    participant Admin
    participant API as POST /api/admin/branding
    participant Lib as storeBrandingAsset
    participant Disk as BRANDING_OVERRIDES_DIR
    participant Route as GET /branding-assets/[asset]
    participant Browser

    Admin->>API: upload logo / favicon / login-bg / logo-email
    API->>Lib: storeBrandingAsset(key, file)
    Lib->>Lib: isAllowedType (no SVG, ICO magic-byte check for favicon)
    Lib->>Lib: sharp re-encode, resize to MAX_EDGE=2576px (favicon exempt)
    Lib->>Disk: write "key.ext", remove stale prior extension
    Note over Lib: audits branding.asset_update (key + ext only)
    Browser->>Route: GET /branding-assets/logo
    Route->>Disk: check "key.ext" for each known extension
    alt override file exists
        Disk-->>Route: file bytes
    else no override
        Route->>Route: fall back to BRANDING_DIR (read-only mount) candidates
    end
    Route-->>Browser: image, X-Content-Type-Options: nosniff (or 404)
```

1. `BrandingAdmin.tsx` uploads one of four asset keys — `logo`,
   `logo-email`, `favicon`, `login-bg` (`BRANDING_ASSET_KEYS`,
   `src/lib/branding-overrides.ts`) — to `POST /api/admin/branding` →
   `storeBrandingAsset(actorId, key, file)`. `isAllowedType` rejects
   anything not PNG/JPEG/WebP (ICO only for `favicon`) — SVG is
   deliberately never accepted here, since this directory takes
   untrusted uploads, unlike the read-only bundled `BRANDING_DIR` skins.
   `logo-email` is further restricted to PNG only, because it's embedded
   in HTML email and Outlook's rendering engine can't display WebP and
   handles JPEG inconsistently.
2. Every accepted image is unconditionally re-encoded through `sharp`
   (never just size-gated and stored as-is — the same "rebuilt from
   decoded pixels" hardening as receipt uploads) and downscaled if
   either edge exceeds 2576px. A favicon (`image/x-icon`) bypasses
   `sharp` entirely — `sharp` can't process ICO — and instead is checked
   against its real magic bytes (`isValidIco`, the first 4 bytes must be
   `00 00 01 00`) rather than trusted by declared content type, since
   this is served back from an **unauthenticated** public endpoint.
3. The file is written to `BRANDING_OVERRIDES_DIR` as `<key>.<ext>`,
   replacing any previously-stored extension for that key (one file per
   key), and the change is audited as `branding.asset_update` (key and
   extension only — never bytes or paths).
4. **Asset route resolution order.** `GET
   /branding-assets/[asset]` (`src/app/branding-assets/[asset]/route.ts`,
   unauthenticated) checks `BRANDING_OVERRIDES_DIR` first — every known
   extension (`.png`, `.jpg`, `.webp`, `.ico`) for the asset's mapped
   override key — and serves the first match. Only if no override file
   exists does it fall back to the fixed candidate list under
   `BRANDING_DIR` (the read-only bind mount, e.g. `logo.svg`/`logo.png`
   for `logo`). Neither found → **404**. Every response, including 404s,
   sets `X-Content-Type-Options: nosniff` as defense-in-depth on this
   public route.
5. **Color settings.** An admin sets brand colors from the same
   Branding page, stored as `AppSetting` keys (`brandPrimary`,
   `brandPrimaryForeground`, `brandAccent`, `brandSurface`).
   `getBranding()` (`src/lib/branding.ts`, React `cache()`d) layers
   `theme.json` under `BRANDING_DIR` (file-based defaults) as the base,
   then overlays any of those four `AppSetting` values that are set — a
   settings-load failure logs and falls back to the `theme.json`
   defaults rather than breaking the page. The merged result is injected
   as CSS custom properties (`--brand-primary`, etc.) in the root
   layout's `<style>` tag (`src/app/layout.tsx`), which Tailwind utility
   classes consume directly.
6. **Theme preference.** `ThemeToggle.tsx` calls `PATCH
   /api/profile/theme`, which sets `User.themePreference`
   (`SYSTEM`/`LIGHT`/`DARK`, default `SYSTEM`). `getSessionThemePreference`
   (`src/lib/theme.ts`, React `cache()`d, so the root layout and the
   `(app)` layout's `ThemeToggle` initial state share one DB read per
   request) reads it server-side and sets `<html data-theme>` in the
   root layout — `SYSTEM`/no session renders no `data-theme` attribute
   at all, letting the OS media query govern; `LIGHT`/`DARK` force it
   regardless of OS setting.

---

See `docs/architecture.md` for the system-level shape these flows run on
(containers, queues, external services, security layering) and
`docs/data-guide.md` for field-level data semantics referenced above
(e.g. exact `Receipt`/`ExpenseReport` field meanings).
