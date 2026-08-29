# Data Guide

This document is for developers extending the app and DBAs/operators who
need to look at or touch data directly. It documents every table
(`prisma/schema.prisma` is the authority — this reflects all 22 models at
HEAD), gives runnable read-only SQL, and says plainly which changes are
safe to make by hand and which are not. It does not repeat the deployment
topology or security layering (see `docs/architecture.md`) or the
step-by-step user journeys (see `docs/flows.md`) — cross-reference those
instead of duplicating them here.

**Safety preamble — read this before touching anything.** Prefer the app
or its API over raw SQL for *any* mutation. Almost every write path here
also does something SQL can't: it flips status columns atomically, writes
an `AuditLog` row in the same transaction, enqueues a follow-on job, or
enforces a business rule (last-admin guard, submit-time validation, the
encryption boundary). A hand-run `UPDATE` skips all of that. The audit
trail (`AuditLog`) is the contract this app has with its auditors and,
ultimately, with CRA — a state change with no corresponding audit entry
is a broken contract, not a shortcut. Section 8 lists what's genuinely
safe to fix directly; Section 9 lists what must never be touched by hand.

## 1. Who this is for

- **Developers** adding a model, a job, a role, or a migration — Sections
  2–5 and 12 are checklists for exactly that.
- **DBAs/operators** who need to look something up, run a report, or fix
  a data problem without waiting on a deploy — Sections 6–9 are for you.
  Read the safety preamble above first.

## 2. Repo tour

| Path | What lives there | Change X here when… |
| --- | --- | --- |
| `src/app` | Next.js App Router: pages under `(app)/`, API routes under `api/`, the unauthenticated `login/` and `branding-assets/[asset]/` routes | adding/changing a page or an HTTP endpoint |
| `src/lib` | Business logic: one module per domain (`reports.ts`, `receipts.ts`, `approvals.ts`, `sage.ts`, `payments.ts`, `archive.ts`, `authz.ts`, `crypto.ts`, `fx/`, `scan/`, `email/`, …) | adding/changing a rule, a query, or a house pattern (Section 3) |
| `src/jobs` | One file per BullMQ queue handler, self-registering via `registerProcessor` on import | adding/changing background-job behavior (Section 12) |
| `src/components` | Client (`"use client"`) and server React components | adding/changing UI |
| `src/types` | Ambient type augmentation (`next-auth.d.ts` extends the session type) | the session shape needs a new field, e.g. a new role |
| `src/worker.ts` | Worker process entrypoint: imports every job module, creates BullMQ `Worker`s, boots the poll-inbox scheduler and optional SMTP fallback listener | wiring a new job into the running worker |
| `prisma` | `schema.prisma` (the model authority), `migrations/`, `seed.ts`, `dimensions-seed-data.ts` | adding/changing a model or a migration (Section 5) |
| `tests` | `unit/` (no DB/Redis), `db/` (real Postgres + Redis, via `vitest.db.config.ts`), `fixtures/` | adding tests for anything above |
| `docs` | This guide, `architecture.md`, `flows.md`, `deploy/*.md` (operator runbook + per-integration setup) | documenting a change |
| `deploy` | `backup/` — the backup sidecar's Dockerfile, crontab, and `backup.sh` | changing backup behavior |
| `branding` | File-based default/fallback brand assets (`theme.json`, `logo.svg`, …); operators can point `BRANDING_DIR` at a sibling directory for an alternate skin | onboarding a new deployment's default look |

## 3. House patterns

A handful of idioms repeat across the codebase. Recognize them instead of
reinventing something weaker.

- **Atomic conditional flip (`updateMany` + count assert).** Every status
  transition that can race (submit, decide, accounting export, mark paid)
  does
  `tx.model.updateMany({ where: { id, <current-status guard> }, data: {
  ...} })` and checks `count === 1` (or `=== expected.length`), throwing a
  "locked"/"already done" error otherwise — the loser's `updateMany`
  simply matches zero rows instead of overwriting a concurrent winner.
  Real pointer: `submitReport` (`src/lib/reports.ts`), the
  `tx.expenseReport.updateMany({ where: { id, status: DRAFT }, ... })`
  guard.
- **Audit-in-transaction.** A state change and its `AuditLog` row commit
  or fail together, in the same `$transaction`. Real pointer:
  `updateUserAdmin` (`src/lib/admin-users.ts`) — `db.$transaction([
  db.user.update(...), db.auditLog.create(...) ])`.
- **Enqueue-after-commit.** The DB transaction representing the state
  change commits first; the follow-on job is enqueued only after, never
  from inside the transaction, so a Redis hiccup can't roll back an
  already-committed state change. Real pointer: `requestArchive`
  (`src/lib/archive.ts`), which inserts the `ArchiveBundle` row in a
  `$transaction` and calls `enqueueBuildArchive(bundle.id)` only after it
  commits.
- **Keyless-skip senders.** Outbound SMS/email helpers no-op with `{
  skipped: true }` (log only) when their provider credentials are unset,
  so the pipeline still runs end-to-end in dev without real Twilio/SMTP2Go
  keys. Real pointer: `sendSms()` (`src/lib/sms.ts`).
- **Existence-hiding 404s.** A denied per-resource access check returns
  404, never 403, so a raw/guessed id can't be used to probe whether a
  resource exists. Real pointer: `GET
  /api/finance/archives/[id]/download` (`src/app/api/finance/archives/
  [id]/download/route.ts`) — unknown id, non-`READY` bundle, and a missing
  file on disk all return the same 404.
- **Seq-guard client fetches.** A client component that re-fetches on
  filter changes stamps each request with an incrementing `seqRef` and
  drops any response whose seq no longer matches the latest, so a slow
  earlier response can't clobber a faster later one. Real pointer:
  `refresh()` in `src/components/finance/QueryScreen.tsx`.
- **Bounded finance windows.** Every finance aggregate query goes through
  a shared filter parser that defaults to YTD, resolves one-sided ranges
  to a bounded window, and hard-rejects (400) any span over 366 days
  rather than silently truncating it. Real pointer: `parseFinanceFilters`
  and `MAX_RANGE_DAYS = 366` (`src/lib/finance-query.ts`).
- **Dark-mode tokens.** Dark-mode CSS keys off `:root:not([data-theme=
  "light"])` (so `SYSTEM` follows the OS media query) and
  `:root[data-theme="dark"]` (forced dark). Real pointer:
  `src/app/globals.css`.
- **Force-dynamic branding rule.** The root layout is `export const
  dynamic = "force-dynamic"` so brand CSS variables (which read
  `AppSetting`/`BRANDING_OVERRIDES_DIR` at request time) are never
  statically cached across clients. Real pointer: `src/app/layout.tsx`.

## 4. Dev environment

- **Services:** `docker compose -f docker-compose.dev.yml up -d --wait`
  starts bare Postgres 16 on `localhost:5433` (user/db `expense`) and
  Redis 7 on `localhost:6380` — no app containers, no volumes for
  receipts/banking/archives, no backup sidecar (that's
  `docker-compose.prod.yml`'s job).
- **`.env`:** `cp .env.example .env`, then set a real `AUTH_SECRET`
  (`openssl rand -base64 32`). Every other key can stay empty in dev —
  the keyless-skip pattern (Section 3) means Twilio/SMTP2Go/FX/Anthropic
  calls just no-op or log instead of erroring, and no auth provider needs
  configuring at all thanks to the dev bypass below (see
  [docs/auth.md](./auth.md) once you do want a real provider configured
  locally).
- **Dev bypass + demo data:** `AUTH_DEV_BYPASS=1 npm run dev` registers a
  Credentials provider that signs in as any existing user by email — no
  OAuth app registration of any kind needed. It's gated by `NODE_ENV !==
  "production"` as well as the flag, so it cannot come alive in a
  production build/runtime by env var alone (`docs/architecture.md`
  Section 4). `SEED_DEMO=1 npm run db:seed` additionally creates demo
  users/receipts on top of the base category seed — dev/sandbox only,
  never in production (`docs/deploy/runbook.md`'s top footgun).
- **The three test suites:**
  - `npm test` (`vitest run`, `tests/unit/**`) — no DB or Redis; pure
    functions, schema/parsing logic, crypto, auth-bypass gating.
  - `npm run test:watch` — same suite, watch mode.
  - `npm run test:db` (`vitest run --config vitest.db.config.ts`,
    `tests/db/**`) — exercises real Postgres + Redis: every domain
    module's actual queries, route handlers, and job processors.
- **The `TEST_DATABASE_URL` consent gate.** `tests/db/setup.ts` runs
  `prisma db push --force-reset` — a full drop-and-recreate — but only
  ever against `TEST_DATABASE_URL` (falling back to
  `postgresql://expense:expense@localhost:5433/expense_test` if unset),
  never against `DATABASE_URL`. That separate env var is the explicit
  opt-in: as long as it points at a disposable database, `npm run test:db`
  can never accidentally wipe your dev (or, far worse, a misconfigured
  prod) database the way running the reset against `DATABASE_URL` could.
  One extra wrinkle applies only to AI coding tools: Prisma's CLI
  (6.19+) detects agentic environments and refuses destructive commands
  like `db push --force-reset` unless the invocation carries a
  non-empty `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION` (any value
  satisfies the guard; this repo's convention is `=ok`). Humans running
  `npm run test:db` in a terminal never see this; an AI assistant
  running the same suite must be given that variable explicitly — it is
  Prisma's own guard, referenced nowhere in this repo's code, and it
  does not weaken the `TEST_DATABASE_URL` isolation above.
  The same setup also obliterates every BullMQ queue this app uses
  (`scan-receipt`, `fetch-fx-rate`, `send-email`, `send-notification`,
  `build-archive`, `poll-inbox`) once globally before any db test file
  runs, so leftover jobs from one test file can't bleed into another's
  queue-draining assertions.
- **Worker:** `npm run worker:dev` (`tsx watch src/worker.ts`) in a second
  terminal — required for scan/FX/email/notification/archive jobs and
  mailbox polling to actually run locally.

## 5. Migration workflow

- **Dev:** `npm run db:migrate` (`prisma migrate dev`) — generates and
  applies a new migration from your `schema.prisma` edits, interactively,
  against `DATABASE_URL`.
- **Prod:** `prisma migrate deploy` runs automatically on every `web`
  container start (`docker/entrypoint-web.sh`, before `next start`) —
  never run `migrate dev` against production.
- **Additive-only discipline.** Nearly every migration in this repo only
  adds (a column, a table, an enum value) — see
  `prisma/migrations/20260731171105_auditor_role/migration.sql`, which is
  a single `ALTER TYPE "Role" ADD VALUE 'AUDITOR';`. Keep it that way:
  destructive changes (dropping/renaming a column or table) need a
  hand-reviewed, backward-compatible plan, not a default `migrate dev`
  auto-diff, since `migrate deploy` runs unattended against live data on
  every deploy. The one exception so far is
  `prisma/migrations/20260821020049_personal_trips/migration.sql`, which
  drops `ExpenseReport.tripId` — a hand-reviewed case, not the auto-diff
  default: the column was never read anywhere in the codebase by the time
  it was dropped (the report/receipt grouping it used to back had already
  moved onto `Receipt.tripId`), so there was no backward-compatibility
  gap to bridge. That's the actual rule going forward: a column drop is
  allowed only when the column is provably dead (grep the whole
  codebase first) or the migration carries its own explicit rollback
  plan in a comment — never a bare `migrate dev` auto-diff against live
  data.
- **The enum `ADD VALUE` caveat.** Postgres doesn't allow a newly added
  enum value to be used in the *same* transaction that added it. Prisma's
  generated migration for an enum addition is already its own
  migration/transaction, so a plain `migrate dev`/`migrate deploy` for
  "add an enum value" is safe as shipped — the caveat only bites if you
  hand-edit a migration to reference the new value inside the same file
  that adds it (e.g. a data-backfill `UPDATE` in the same `.sql`). Don't
  do that; split it into a follow-up migration instead.
- **Checklist: adding a column or model.**
  1. Edit `prisma/schema.prisma`.
  2. `npm run db:migrate` and name the migration.
  3. **Check the omit/select gates.** Every API route that serializes a
     model (most `GET`/`PATCH` handlers under `src/app/api/**`) either
     lists explicit fields or relies on Prisma's default "return every
     column" behavior — a new column on `User` or `BankingInfo`
     especially can silently start riding along in a response that never
     meant to expose it. Grep for the model's existing `select`/`include`
     blocks and decide deliberately whether the new column belongs there.
  4. Add/extend tests in `tests/db/schema.test.ts` and the relevant
     domain test file.
- **Destructive commands — test DB only.** `prisma migrate reset` and
  `prisma db push --force-reset` both drop and recreate the target
  database. Never run either against `DATABASE_URL` for a dev database
  you care about, and never against a production database — they belong
  only in `tests/db/setup.ts`'s automated flow against
  `TEST_DATABASE_URL` (Section 4).

## 6. Table reference

All 22 models in `prisma/schema.prisma`, table names identical to model
names (no `@@map` anywhere in the schema, confirmed by `\dt` against the
dev database — e.g. `"Receipt"`, `"ExpenseReport"`, quoting required in
SQL because Postgres folds unquoted identifiers to lowercase).

**User.** One row per person, identity-provider-agnostic. Key columns:
`email` (unique), `role` (`Role` enum:
`EMPLOYEE`/`FINANCE`/`ADMIN`/`AUDITOR`), `passwordHash` (nullable;
argon2id, set only via the invite/reset or first-admin-bootstrap flows —
see [docs/auth.md](./auth.md), never a public signup form), `disabled`
(session-revoking kill switch, checked on every session read), `managerId`
(self-relation), `phone` (**PII**, E.164, unique, nullable),
`phoneVerifiedAt`, `themePreference`. Relations: `identities`
(`AuthIdentity[]`, below), `receipts`, `reports`, `reportsMarkedPaid`
(reports this user marked paid), `auditLogs`, `bankingInfo` (1:1),
`archiveBundles` (requested by this user), `manager`/`directReports`
(self), `alternateEmails`. There is no `entraOid` column — sign-in
identity moved to the `AuthIdentity` table below when auth was
generalized from Entra-only to pluggable multi-provider.

**AuthIdentity.** One row per `(provider, subject)` a `User` has signed
in with — the general per-provider link table that replaced the old
Entra-specific `entraOid` column, so one person can hold sign-in methods
across several providers (Entra, Google, OIDC, and/or password) on a
single account. Key columns: `provider` (`"microsoft-entra-id"` |
`"google"` | `"oidc"` | `"password"`), `subject` (the provider's stable
subject id; for `"password"`, the `userId` itself), unique together.
Cascade-deletes with its parent `User`. Created/looked up by
`resolveOrProvisionUser` (`src/lib/auth/provision.ts`) on every OAuth
sign-in — see [docs/auth.md](./auth.md) for the full access-gate and
provisioning rules.

**PasswordSetToken.** The single-use, time-limited token behind both the
invite ("set your password") and forgot-password flows. Key columns:
`userId`, `tokenHash` (**sha256 of the raw token — only the hash is ever
persisted**, so a DB read/leak alone can't be used to set an account's
password; the raw token exists only in the emailed link), `expiresAt`,
`usedAt` (null until consumed). See [docs/auth.md](./auth.md) §3–4 for
the invite/reset and first-admin-bootstrap flows this backs.

**Receipt.** The core intake unit. Key columns: `ownerId`, `imagePath`
(**filesystem pointer** into `RECEIPTS_DIR`, not the image itself),
`source` (`WEB`/`SMS`/`EMAIL`), `scanStatus` (**app-managed state
machine**: `PENDING`→`SCANNED`/`FAILED`, only ever changed by the scan
job or the manual-entry `markScanned` path — see Section 8), `scanError`,
extracted fields (`merchant`, `merchantNormalized`, `purchaseDate`,
`jurisdiction`, `currency`, `total`), category fields
(`suggestedCategoryId`/`categoryId`), `reason` (required at submit, not
at intake), FX fields (`fxRate`, `fxRateDate`, `fxProvider`, `fxManual`,
`homeAmount`), `taxWarnings` (JSON), `reportId`/`tripId`. Relations:
`owner`, `suggestedCategory`/`category`, `report`, `trip`, `lineItems`,
`taxes`.

**ReceiptLineItem.** One row per line on a receipt. Key columns:
`description`, `quantity`, `amount`, `categoryId`. Cascade-deletes with
its parent `Receipt`.

**ReceiptTax.** One row per tax component on a receipt. Key columns:
`type` (`TaxType` enum), `amount` (original currency), `homeAmount`
(CAD), `rate`, `reclaimable` (**app-managed**: set by `isReclaimable()`
during scan, not user-editable), `registrationNumber`. Cascade-deletes
with its parent `Receipt`.

**ExpenseReport.** A submittable bundle of receipts. Key columns:
`status` (**app-managed state machine**: `DRAFT`→`SUBMITTED`→
`APPROVED`/`REJECTED`, flipped only via the atomic-conditional-update
house pattern in `reports.ts`/`approvals.ts` — see Section 3),
`submittedAt`, `decidedAt`, `approverComment`,
`exportedAt` (formerly `sageExportedAt`; **app-managed**: null until the
active export target's adapter stamps it, atomically — accounting export
is a pluggable adapter model, see
[`docs/accounting-export.md`](./accounting-export.md)),
`paidAt`/`paidById` (**app-managed**: null until
`setReportPaid` stamps them, atomically). Relations: `owner`, `paidBy`,
`receipts`. (Plan 22: `tripId` was removed — a report no longer
references a trip directly. It's assembled from receipts, each of which
may carry its own `tripId`; the report and approver views group receipts
by `tripId`, headed by the trip's label — computed at render time, not
stored on the report.)

**Trip.** Owner-scoped (Plan 22): `ownerId` NOT NULL, `@@unique([ownerId,
name])` — a trip's name only has to be unique among that owner's own
trips, not globally, so two different people (or the same person in two
different years) can each have a "scale". Key columns: `destination`,
`startDate`/`endDate` (both optional). No display string is stored —
`tripLabel()` (`src/lib/trip-label.ts`, re-exported from
`src/lib/trips.ts` for server callers) derives `<year> <email-local-part>
: <name>` at render time, from the trip's `startDate` (falling back to
`createdAt`) and the owner's — unique — email, so correcting either later
updates every rendering of the label immediately. Relations: `owner`,
`receipts` (`Receipt.tripId`, optional, `ON DELETE SET NULL`);
`ExpenseReport.tripId` was removed (Plan 22 — see the ExpenseReport
paragraph). Audited as `trip.create`/`trip.update`/`trip.delete`.
`deleteTrip` is owner-only and refuses (`/in use/`) while any receipt
still references the trip — the FK itself would silently `SET NULL` on
delete, so the in-use check is an app-layer guard, not a database
constraint. **Deploy note:** the `personal_trips` migration backfills
every existing trip's new `ownerId` from its `trip.create` audit-log row
(`actorId`), falling back to the oldest `ADMIN` user when a trip's
creator can't be resolved (deleted user, missing audit row); the
subsequent `ALTER COLUMN ownerId SET NOT NULL` aborts the deploy if any
trip is still ownerless at that point — which requires both a trip with
no resolvable creator *and* no `ADMIN` user in the database at all. Every
real deployment bootstraps at least one `ADMIN` via `ADMIN_EMAILS`, so
this is a theoretical, noted-for-operators risk rather than an expected
failure.

**Category.** Admin/finance-maintained expense categories. Key columns:
`description` (fed into the Claude scan prompt), `glCode` (formerly
`sageCode`; nullable — required before a report containing a receipt in
that category can be exported to Sage Intacct specifically; the generic-CSV
export targets don't enforce it), `active` (soft-deactivation flag; see
Section 8).

**FxRate.** A cache row per `(date, fromCurrency, toCurrency)` so a given
day/pair is fetched from the FX provider once. Key columns: `rate`,
`provider`. Unique on `(date, fromCurrency, toCurrency)`.

**AuditLog.** The append-only audit trail — see Section 9, never hand
edit. Key columns: `actorId` (nullable, for unauthenticated
rejections), `action` (e.g. `"report.submit"`), `targetType`/`targetId`,
`detail` (JSON). Indexed on `(targetType, targetId)`.

**InboundEmail.** **App-managed dedupe/state-machine row** per polled
O365 mailbox message. Key columns: `messageId` (unique — Graph's
`internetMessageId`; the idempotency guard against a retried poll
reprocessing the same message twice), `status` (`PENDING`→
`PROCESSED`/`REJECTED`), `reason`. See the model's own schema comment for
the full crash-recovery semantics. Used only by the mailbox-polling
intake path — the SMTP fallback path has no equivalent table.

**PhoneVerification.** Short-lived SMS verification codes. Key columns:
`userId` (plain string, **no DB-level foreign key** — application
convention only), `phone`, `code`, `attempts`, `expiresAt`.

**UserEmail.** Plan 21 — a user's additional inbound-receipt sender
addresses. Key columns: `userId` (FK, cascade), `email` (**PII**, unique,
stored lowercased), `verifiedAt` (null = pending), `code`/`codeExpiresAt`/
`attempts` (the 6-digit verification state, 10 min / 5 tries; a new code
can be requested at most once per minute). Only rows with `verifiedAt` set
ever match an inbound message; the address is never a login identity and
never a notification recipient. Audit actions: `user.alt_email_added`,
`user.alt_email_code_resent`, `user.alt_email_verified`,
`user.alt_email_removed` (admin removals carry the admin as `actorId`,
`detail.byAdmin: true`).

**AppSetting.** Free-form key/value store (`key` PK, `value` string).
Known keys in use (`SETTINGS_KEYS`, `src/lib/settings.ts`): `qcRegistered`,
`homeCurrency`, `activeExportTarget`, `exportConfig` (the accounting-export
adapter model's settings — see
[`docs/accounting-export.md`](./accounting-export.md)),
`brandPrimary`/`brandPrimaryForeground`/`brandAccent`/`brandSurface`. The
legacy `sageLocationId`/`sageDeptId` keys no longer exist — the
`settings_export_config` migration folded their values into
`exportConfig["sage-intacct"].locationId`/`.deptId` and deleted the old
rows.

**ArchiveBundle.** **Immutable, app-managed** yearly audit-package
metadata. Key columns: `year`, `version` (unique together — regenerating
a year inserts the next version, never overwrites), `status`
(**app-managed state machine**: `PENDING`→`BUILDING`→`READY`/`FAILED`),
`path` (**filesystem pointer**, set once `READY`), `sizeBytes`,
`manifestSha256`, `requestedById`, `completedAt`.

**BankingInfo.** One row per user (1:1 with `User`) holding direct-deposit
details. Key columns: `chequeImagePath` (**filesystem pointer** into
`BANKING_DIR`), `transitNumber`/`institutionNumber`/`accountNumber`
(**sensitive — AES-256-GCM ciphertext**, format `iv:tag:ciphertext`
base64; see the callout below), `confirmedAt`.

**Entity.** A corporate entity / Sage `LOCATION_ID` dimension
(admin-managed). Key columns: `name` (unique), `code` (unique — the
`LOCATION_ID`), `active`, `isDefault` (exactly one row true at a time,
server-enforced by an atomic flip plus a raw partial unique index
`WHERE "isDefault" = true`). Relations: `receipts` (every receipt carries a
required `entityId`).

**Department.** A Sage `DEPT_ID` dimension (admin-managed). Key columns:
`code` (unique), `name`, `active`. Relations: `users` — a user optionally
belongs to one, and the export reads it through the receipt's owner.

**AccountingConnection.** One row per connected **live** accounting
provider. Key columns: `provider`, `realmId` (account/company/tenant id,
`@@unique([provider, realmId])`), `accessToken`/`refreshToken`
(**sensitive — AES-256-GCM ciphertext**: OAuth tokens, or a JSON
`{userId, userPassword}` blob for Sage's session auth),
`accessExpiresAt`/`refreshExpiresAt`, `status`, `orgName`. Read/written only
through `src/lib/integrations/connection-store.ts` by the QuickBooks Online
/ Xero / Sage Intacct / NetSuite live connectors.

**AccountingExportRef.** One row per document posted into a live accounting
system. Key columns: `reportId`, `provider`, `realmId`, `externalId` (the
external record's id), `externalType`, `syncToken`, `status`, `subGroup`
(`""` for the single-document connectors; the NetSuite subsidiary id when
one report posts as several Vendor Bills), keyed
`@@unique([reportId, provider, subGroup])`. This is what makes a live export
idempotent (retries adopt the existing record) and voidable.

**Job.** The durable Postgres-backed queue row used on the no-Redis path
(`QUEUE_DRIVER=postgres`). Key columns: `queue`, `data` (JSON payload),
`state` (`PENDING`/`ACTIVE`/`FAILED`), `attemptsMade`, `runAt`,
`lockedAt`/`lockedBy`, `lastError`. Rows are claimed with
`SELECT … FOR UPDATE SKIP LOCKED`; the BullMQ/Redis driver never touches
this table. See Section 10.

### Sensitive columns

- **`BankingInfo.transitNumber` / `.institutionNumber` /
  `.accountNumber`** — encrypted at the application layer
  (`src/lib/crypto.ts`, AES-256-GCM) before ever reaching Postgres.
  What's stored is `iv:tag:ciphertext` (base64), **useless via SQL** —
  there is no way to recover the plaintext from a `psql` session or a
  `pg_dump`. Decryption requires `APP_ENCRYPTION_KEY` (32-byte,
  base64-encoded), which lives **only** in `.env` on the app host and is
  used exclusively by the app's own authorized GET paths (owner profile,
  finance banking list). Keep it that way — never add a SQL-level
  decryption path.
- **`User.phone`** — PII (E.164 phone number).
- **`Receipt.imagePath`**, **`BankingInfo.chequeImagePath`**,
  **`ArchiveBundle.path`** — filesystem pointers, not the file contents.
  The actual bytes live under `RECEIPTS_DIR`/`BANKING_DIR`/`ARCHIVE_DIR`
  on disk (or the corresponding Docker volume in prod), which is why
  full-disk encryption is a required precondition in the runbook
  (`docs/architecture.md` Section 8).

## 7. Read-only access recipes

Connect read-only, in prod:

```bash
docker compose -f docker-compose.prod.yml exec postgres \
  psql -U expense -d expense
```

In dev, the equivalent is `docker exec -it expense-postgres-1 psql -U
expense -d expense` (container name depends on your compose project).
**Always set this first**, so a typo can't turn a lookup into a mutation:

```sql
SET default_transaction_read_only = on;
```

Every query below was run against the dev database at this branch's HEAD
to confirm it executes; sample output is redacted/replaced with
illustrative values.

**Receipts by person and month:**

```sql
SELECT u."displayName", date_trunc('month', r."purchaseDate")::date AS month,
       count(*) AS receipts, sum(r."homeAmount") AS total_cad
FROM "Receipt" r
JOIN "User" u ON u.id = r."ownerId"
WHERE r."purchaseDate" IS NOT NULL
GROUP BY u."displayName", month
ORDER BY month DESC, u."displayName"
LIMIT 10;
```

```
 displayName |   month    | receipts | total_cad
-------------+------------+----------+-----------
 Jane Doe    | 2026-07-01 |        3 |    584.52
```

**Unpaid, approved report totals (money still owed, per Flow 7's
unpaid-ignores-range rule — this has no date filter for the same reason):**

```sql
SELECT u."displayName", er.id AS report_id, er.name, er."decidedAt",
       (SELECT coalesce(sum(r2."homeAmount"), 0)
          FROM "Receipt" r2 WHERE r2."reportId" = er.id) AS report_total_cad
FROM "ExpenseReport" er
JOIN "User" u ON u.id = er."ownerId"
WHERE er.status = 'APPROVED' AND er."paidAt" IS NULL
ORDER BY er."decidedAt" ASC NULLS LAST
LIMIT 10;
```

```
 displayName |         report_id         |          name           |        decidedAt        | report_total_cad
-------------+----------------------------+--------------------------+--------------------------+------------------
 Jane Doe    | c000000000000000000000001 | Client visit — Seattle  | 2026-07-31 00:57:02.514 |           579.02
```

**Audit trail for one report** (swap in a real `ExpenseReport.id`):

```sql
SELECT al."createdAt", al.action, al."targetType", al."targetId", al.detail
FROM "AuditLog" al
WHERE al."targetType" = 'ExpenseReport' AND al."targetId" = '<report-id>'
ORDER BY al."createdAt" DESC
LIMIT 20;
```

```
        createdAt        |    action     |  targetType   |         targetId          |                     detail
--------------------------+---------------+---------------+----------------------------+--------------------------------------------------
 2026-07-31 16:54:32.813 | report.paid   | ExpenseReport | c000000000000000000000002 | {"reportId": "c000000000000000000000002"}
 2026-07-31 05:45:02.872 | report.submit | ExpenseReport | c000000000000000000000003 | {"approverIds": ["c00000000000000000000004"]}
```

**Category spend, current calendar year:**

```sql
SELECT c.name AS category, count(r.id) AS receipts, sum(r."homeAmount") AS total_cad
FROM "Receipt" r
JOIN "Category" c ON c.id = r."categoryId"
WHERE r."purchaseDate" >= date_trunc('year', now())
GROUP BY c.name
ORDER BY total_cad DESC NULLS LAST
LIMIT 10;
```

```
 category | receipts | total_cad
----------+----------+-----------
 Travel   |        1 |    579.02
 Meals    |        1 |
```

## 8. Safe-tweak recipes

**Prefer the app for all of these:**

| Task | Where |
| --- | --- |
| Fix a category name/description/GL code | Admin → Categories (`/admin/categories`, `CategoryAdmin.tsx` → `PATCH /api/admin/categories/[id]`) |
| Deactivate a category | Same screen — the `active` checkbox (soft-deactivate; `active: false` categories stay on historical receipts but drop out of the scan prompt and new-selection lists) |
| Correct an FX rate | Receipt editor's exchange-rate field — `PATCH /api/receipts/[id]` with `fxRate` set; this is the audited manual-override path (`fx.manual_override`), not a raw `UPDATE` |
| Mark a report paid/unpaid | Finance → Export (`/finance/export`, `ExportView.tsx`'s `togglePaid` → `PATCH /api/finance/reports/[id]/paid`) |
| Change a user's role or manager | Admin → Users (`/admin/users`, `UserAdminTable.tsx` → `PATCH /api/admin/users/[id]`) — this is also where the last-admin guard and cycle check live; a raw `UPDATE` bypasses both |

**Re-running a failed scan.** There is **no requeue/rescan path** in this
codebase — grepped `src/jobs` and every `src/app/api/receipts/**` route
to confirm. A `Receipt` in `scanStatus: FAILED` has exactly two ways
forward, both already in the app: (1) manual entry — `PATCH
/api/receipts/[id]` with `markScanned: true` plus merchant/total/
currency/purchaseDate (`updateReceipt` only accepts this transition from
`FAILED`, per `src/lib/receipts.ts`), which is what `ReceiptEditor.tsx`'s
"mark complete" checkbox does; or (2) delete the row and have the
employee re-upload — there's no `DELETE /api/receipts/[id]` route either,
so "re-upload" in practice means submitting a new receipt and leaving the
old `FAILED` one as dead weight — which is fine: the row is inert, and
the note below explains why deleting it by hand is never acceptable. If you're tempted to flip
`scanStatus` back to `PENDING` by hand to force a re-scan: don't — there
is no BullMQ job re-enqueued by that update, so the row would just sit at
`PENDING` forever with no worker ever picking it up again.

**SQL-acceptable mutations: none by default.** Every column above that
looks tempting to edit directly is either an atomically-guarded state
machine (Section 6) or has an app path that also writes the paired
`AuditLog` entry. A hand-run `UPDATE` changes the data but not the trail,
which is a bigger problem than the original issue for anything Finance or
an auditor will later rely on. There is no exception to this — including
for a stray `Receipt` row that failed to scan and was never completed
(case (2) above). The app deliberately exposes no delete path for receipts, and a
hand-run `DELETE` would leave no legitimate trail: never insert your own
`AuditLog` rows to paper over one (Section 9 — a hand-written audit
entry is indistinguishable from a falsified one). Leave the failed row
in place — it is inert (never attaches to a report, never exports) —
and if stray rows genuinely accumulate, flag it to a developer so a
proper, audited cleanup path can be built into the app.

## 9. NEVER touch by hand

- `ExpenseReport.paidAt` / `.paidById` / `.exportedAt` / `.status` —
  atomically-guarded state machine columns; a hand edit can desync them
  from their guard conditions (e.g. a `paidAt` set without
  `exportedAt` breaks the export-then-pay ordering `setReportPaid`
  enforces).
- `Receipt.scanStatus` — same reasoning; see Section 8's rescan note.
- `ArchiveBundle.status` — same reasoning; see Section 10's stale-`
  BUILDING` guidance instead of editing this by hand.
- `AuditLog` — **never** insert, update, or delete rows here directly. It
  is the audit trail; hand-editing it is indistinguishable from
  falsifying the record.
- `_prisma_migrations` — Prisma's own migration ledger; editing it
  desyncs the tracked schema state from the real one.
- `BankingInfo.transitNumber` / `.institutionNumber` / `.accountNumber`
  — ciphertext; there's nothing meaningful to "fix" here via SQL, and
  writing a plaintext value into these columns would silently break
  decryption (the app expects `iv:tag:ciphertext`, not raw digits).
- `ArchiveBundle` rows and the zip files they point at — immutable by
  contract (Section 10 of `docs/architecture.md`, "archive-and-keep").
  Never edit a `READY` row or its file in place; request a new version
  instead.
- `InboundEmail.messageId` — the dedup guard against reprocessing the
  same polled message twice; never edit or delete rows here to "retry" a
  message (see Section 10 instead).

## 10. Queues & jobs ops

Queues (`src/lib/queue.ts`): `scan-receipt`, `fetch-fx-rate`,
`send-email`, `send-notification`, `build-archive`, `poll-inbox`
(repeatable scheduler only, no producer-side `attempts`/`backoff`). Full
producer/consumer/retry table: `docs/architecture.md` Section 6.

**Checking depth/failed jobs.** From a host with the app's `node_modules`
(e.g. `docker compose -f docker-compose.prod.yml exec worker sh`, or a
local `npx tsx` against `REDIS_URL`), a short BullMQ script gives an
accurate count without touching Redis's binary encoding directly:

```ts
import { Queue } from "bullmq";
const q = new Queue("scan-receipt", { connection: { host: "localhost", port: 6380 } });
console.log(await q.getJobCounts("waiting", "active", "delayed", "failed", "completed"));
await q.close();
```

(Verified against the dev stack — swap `host`/`port` for prod's
`REDIS_URL`, or reuse `connectionOptions()` from `src/lib/queue.ts`
directly if running inside the app's module graph.) For a quick eyeball
without a script, `redis-cli KEYS "bull:<queue>:*"` inside the Redis
container lists the queue's internal keys (`wait`, `active`, `failed`,
`meta`, per-job-id hashes) — fine for a one-off look, but prefer
`getJobCounts`/`getJobs("failed")` for anything you're going to act on,
since raw key inspection doesn't decode job payloads or failure reasons.

**Retry semantics.** Each queue's `attempts`/backoff are fixed at enqueue
time (`SCAN_OPTS`, `FX_OPTS`, etc. in `src/lib/queue.ts`) — BullMQ retries
automatically up to that count with exponential backoff; there's no
separate manual "retry" action needed for a job still within its attempt
budget. A job that's exhausted its attempts and landed in `failed` needs
a new enqueue to run again — for `scan-receipt` specifically, that means
one of the two paths in Section 8 (there's no generic "requeue this job"
tool in the codebase).

**Obliterate-in-tests caveat.** `tests/db/setup.ts` calls
`queue.obliterate({ force: true })` on all six queues once, globally,
before the `db` test suite runs, so tests don't see leftover jobs from a
previous run. **Never run an obliterate against a queue whose connection
resolves to your prod `REDIS_URL`** — it force-deletes every job,
including ones mid-flight.

**Stale `BUILDING` archive rows.** If the worker crashes or is killed
mid-build, an `ArchiveBundle` row can be left stuck in `status: BUILDING`
forever — there's no watchdog that times it out. Per the immutability
contract (Section 9), don't hand-flip that row to `FAILED` or `PENDING`
to "unstick" it. Just request a new archive for that year from the UI
(`/finance/archives`) — `requestArchive` always inserts the next
`(year, version)` row and never touches an existing one, so the stuck row
just sits there as a harmless (if slightly confusing) `BUILDING` entry
history.

## 11. Backups, restore, archives

Full procedures live in the operator runbook
(`docs/deploy/runbook.md` Section 10) — this is the DBA-relevant summary,
not a duplicate.

- **What's in the nightly `pg_dump`:** Postgres only — every table in
  Section 6, including `BankingInfo`'s ciphertext (still ciphertext in
  the dump; the backup itself is additionally `age`-encrypted).
- **What's NOT in it:** the `receipts`, `banking`, and `archives`
  Docker volumes (actual image/cheque files and archive zips) — those
  rely on the server's required disk encryption, not the backup
  rotation. `Receipt.imagePath` et al. pointing at a file doesn't mean
  the file travels with a `pg_dump` restore.
- **Restore drill cadence:** quarterly, always against an isolated
  scratch stack — never the live production stack (runbook Section 10).
- **Archive immutability:** yearly `ArchiveBundle` zips
  (`/finance/archives`) are point-in-time snapshots, not covered by the
  nightly backup rotation, and must be copied off-server manually and
  retained ≥ 6 years (CRA's records-retention minimum). Regenerating a
  year creates a new version; it never overwrites (Section 9).

## 12. Checklists

**Add a migration.** Edit `prisma/schema.prisma` → `npm run db:migrate`
(names + applies it against dev) → check omit/select gates on any route
serializing the changed model (Section 5) → add/extend tests.

**Add a background job** (grepped against the real `build-archive`/
`poll-inbox` wiring in `src/lib/queue.ts`, `src/jobs/`, `src/worker.ts`,
and `tests/db/setup.ts`):

1. `src/lib/queue.ts` — add a `QUEUE_<NAME>` constant, a `JobsOptions`
   object (`attempts`/backoff), and an `enqueue<Name>()` helper.
2. `src/jobs/<name>.ts` — new file; `registerProcessor(QUEUE_<NAME>,
   handler)` on import (self-registration — no separate registry edit
   needed beyond this import).
3. `src/worker.ts` — add `import "./jobs/<name>";` so the module (and
   therefore its `registerProcessor` call) actually runs at worker boot.
4. `tests/db/setup.ts` — add the new queue name string to the
   `QUEUE_NAMES` obliterate list (Section 10), or a leftover job from an
   earlier db-test run can bleed into a later one.

**Add a role** (the exact sweep Plan 8 Task 3 did for `AUDITOR` — repeat
every one of these for a new role, verified against the current code):

1. `prisma/schema.prisma` — add the value to the `Role` enum; migrate
   (Section 5's `ADD VALUE` caveat applies).
2. `src/lib/authz.ts` — add it to the `RoleString` union type, and to
   every `SECTION_ROLES` entry it should have access to (be deliberate —
   don't just add it everywhere; `AUDITOR` is intentionally excluded from
   `approvals`/`finance`/`admin`).
3. `src/app/api/admin/users/[id]/route.ts` — add it to the zod `role`
   enum so the admin PATCH route accepts it.
4. `src/components/UserAdminTable.tsx` — add an `<option>` so admins can
   actually assign the role from the UI.
5. Any per-resource access helper the role needs
   (`canAccessReceipt`/`canAccessReceiptAsApprover`/
   `canAccessReceiptAsAuditor`/`canAccessBanking` in
   `src/lib/receipt-files.ts`/`src/lib/banking.ts`) — extend the ones
   that should grant this role access.
6. `src/types/next-auth.d.ts` — add it to both role union literals
   (`Session.user.role` and the JWT `role` field) so the session type
   stays in sync.
7. Tests — extend the access-matrix tests to assert the new role passes
   the sections it should and fails the ones it shouldn't.

**Add an env key.** `.env.example` (dev default/blank) →
`.env.production.example` (prod default/blank, with a comment) →
`docs/deploy/runbook.md` (which `.env` block it belongs in, and whether
it's one of the "must differ per environment" keys in Section 6) →
`docker-compose.prod.yml` only if the key is interpolated into compose
itself (e.g. a volume host path or a port mapping) rather than just read
from `env_file` by the app process.

---

See `docs/architecture.md` for the system-level shape (containers,
queues, external services, security layering) and `docs/flows.md` for
the end-to-end user journeys that produce and consume this data.
