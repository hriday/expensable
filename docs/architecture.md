# System Architecture

This document is for engineers deploying, operating, or extending the expense
app: it explains how the pieces fit together, what talks to what, and why a
handful of deployment and security decisions were made the way they were. It
does not cover day-to-day usage (see the in-app help) or field-level data
semantics (see `docs/data-guide.md`) or step-by-step user journeys (see
`docs/flows.md`). Everything below reflects the code and configuration in
this repository at the time of writing, not aspirational design.

## 1. System overview

The app ships as a single Docker image (`expense:latest`) run in two modes —
a `web` container serving the Next.js app and a `worker` container running
background jobs and the mailbox/SMTP intake pollers — plus Postgres, Redis,
and a backup sidecar. There is no bundled reverse proxy: the operator runs
their own TLS-terminating proxy in front of `web`.

The stack splits cleanly into three views — the synchronous request
path, the asynchronous worker, and the backup path — drawn separately
here so each stays legible.

**Request path (synchronous):**

```mermaid
flowchart LR
    Browser["Browser"] --> Proxy["Operator TLS proxy"]
    TwilioIn["Twilio\n(signed MMS webhook)"] --> Proxy
    Proxy -->|"HTTP + forwarded headers"| Web[["web container\n(Next.js, App Router)"]]
    Web --> PG[("Postgres 16\nvolume: pgdata")]
    Web --> Redis[("Redis 7\nvolume: redisdata")]
    Web --> Files[["file volumes\nreceipts / banking / archives\nbranding-overrides / branding (ro)"]]
    Web -.->|"OAuth/OIDC login\n(pluggable — Entra shown)"| Entra["Microsoft Entra ID"]
    Web -.->|"fetch MMS media"| TwilioMedia["Twilio media API"]
```

**Asynchronous work (worker container):**

```mermaid
flowchart LR
    Redis[("Redis 7\nqueues + schedulers")] -->|"BullMQ jobs"| Worker[["worker container\n(jobs, poll-inbox scheduler,\nSMTP fallback listener)"]]
    Worker --> PG[("Postgres 16")]
    Worker --> Files[["file volumes\nreceipts / banking / archives\nbranding (ro)"]]
    Worker -->|"scan-receipt"| Anthropic["Anthropic API"]
    Worker -->|"fetch-fx-rate"| FX["FX provider"]
    Worker -->|"poll-inbox"| Graph["Microsoft Graph\n(receipts mailbox)"]
    Worker -->|"send-email"| SMTP2Go["SMTP2Go"]
    Worker -->|"send-notification"| TwilioSMS["Twilio SMS"]
    MailSenders["Non-O365 mail senders\n(SMTP fallback, off by default)"] -.->|"port 25/2525"| Worker
```

Graph API calls authenticate with a client-credentials token from
Microsoft Entra ID; if Entra is also the configured sign-in provider, this
reuses the same app registration as OIDC login (the mailbox poller needs
Entra either way — it's the only supported mailbox-intake integration —
independent of which provider(s) handle interactive sign-in). The token
round-trip is omitted from the diagram for legibility. Interactive sign-in
itself is pluggable — Entra, Google, a generic OIDC provider, and/or
email+password can each be turned on independently; see
[docs/auth.md](./auth.md) for the full matrix and Section 4 below. The
worker's file volumes omit `branding-overrides` — only `web` serves
uploaded branding assets.

**Backups:**

```mermaid
flowchart LR
    PG[("Postgres 16")] -->|"nightly pg_dump (03:17 UTC)"| Backup[["backup sidecar\ncron / pg_dump piped to age"]]
    Backup -->|"encrypted .sql.age, keep 30"| BackupVol[("backups volume")]
    BackupVol -.->|"operator copies off-server"| Offsite["off-server storage"]
```

**Browser.** Employees, managers, finance, admins, and auditors all use the
same web UI; what they can see is gated by role (Section 4).

**Operator TLS-terminating reverse proxy.** Not part of the shipped stack.
The operator points their own proxy (whatever they already run) at
`WEB_BIND` (loopback-only by default, `127.0.0.1:3000`) and terminates
HTTPS there. `AUTH_TRUST_HOST=true` tells Auth.js to trust the proxy's
forwarded `Host`/`Proto` headers, and `APP_URL` is the canonical public URL
used for auth callbacks, email links, and Twilio signature validation.

**web container.** Runs `next start` via `docker/entrypoint-web.sh`. Serves
every page and API route, handles the Entra OIDC login flow, and — because
Twilio's inbound MMS webhook is a synchronous HTTP POST — handles the
entire inbound-SMS pipeline (signature check, media download, receipt
creation) inline in the request, not as a queued job.

**worker container.** Same image, overridden `command: npx tsx
src/worker.ts`. Runs every BullMQ queue consumer, the repeatable
`poll-inbox` mailbox-polling scheduler, and — only when
`SMTP_INBOUND_ENABLED=1` — the self-hosted inbound SMTP fallback listener.
See Section 6 for its boot sequence.

**Postgres 16.** The single source of truth: users, receipts, reports,
audit log, archive metadata, and encrypted banking ciphertext. Both `web`
and `worker` connect via `DATABASE_URL`; `web`'s container start runs
`prisma migrate deploy`.

**Redis 7.** The BullMQ broker only — no application data lives here. Runs
with `--appendonly yes` for durability of in-flight/queued jobs.

**Volumes.** `pgdata` (Postgres data directory), `redisdata` (Redis AOF),
`receipts` (`/data/receipts`, receipt images), `banking` (`/data/banking`,
void-cheque images), `archives` (`/data/archives`, yearly zip bundles),
`branding-overrides` (`/data/branding-overrides`, admin-uploaded skin
assets), and a host bind mount at `/branding` (read-only, the file-based
branding default/fallback). `backups` is a separate volume used only by the
backup sidecar.

**Backup sidecar.** A small cron container (`deploy/backup`) that
`pg_dump`s Postgres nightly and pipes the dump through `age` public-key
encryption before it ever touches disk. It backs up Postgres only — the
receipts/banking/archives volumes rely on the required server disk
encryption instead (Section 8).

**External services.** The configured auth provider(s) — Entra ID, Google,
a generic OIDC provider, and/or email+password (see
[docs/auth.md](./auth.md)) — plus Entra ID specifically for Graph token
issuance, Microsoft Graph (mailbox polling), Anthropic (receipt scanning),
an FX rate provider, Twilio (SMS intake and notifications), and SMTP2Go
(transactional email). Each is detailed in Section 7.

## 2. Tech stack & versions

| Technology | Version | Used for |
| --- | --- | --- |
| Next.js | 15.5.21 | App Router UI and every API route, one codebase |
| React | 19.1.0 | UI rendering |
| TypeScript | ^5 | Application language |
| Prisma / `@prisma/client` | ^6.19.3 | ORM, migrations, and the Postgres client |
| BullMQ | ^5.81.2 | Background job queues and the repeatable poll-inbox scheduler |
| ioredis | ^5.11.1 | Redis client BullMQ is built on |
| Tailwind CSS | ^4 | Utility CSS, consumes brand CSS variables |
| Postgres | 16 (`postgres:16` image) | Primary datastore |
| Redis | 7 (`redis:7` image) | BullMQ broker |
| `node:22-bookworm-slim` | — | Base image for every Dockerfile stage |
| Auth.js (`next-auth`) | ^5.0.0-beta.32 | Session management; pluggable providers — Entra ID, Google, generic OIDC, email+password (see [docs/auth.md](./auth.md)) |
| `@anthropic-ai/sdk` | ^0.115.0 | Claude receipt scanning with structured outputs |
| `sharp` | ^0.35.3 | Image re-encode/resize for every stored upload |
| `heic-convert` | ^2.1.0 | HEIC/HEIF to JPEG conversion |
| `mailparser` / `mailauth` | ^3.9.14 / ^4.13.3 | Inbound SMTP parsing and SPF/DKIM/DMARC checks |
| `smtp-server` | ^3.19.2 | Inbound SMTP fallback listener |
| `twilio` | ^6.0.2 | Outbound SMS send and inbound webhook signature validation |
| `recharts` | ^3.10.1 | Finance dashboard charts |
| `archiver` | ^8.0.0 | Yearly archive bundle zip creation |
| `zod` | ^4.4.3 | Schema validation (scan output, settings, request bodies) |
| `vitest` | ^3.2.7 | Test runner (`npm test`, `npm run test:db`) |

## 3. Tenancy & deployment model

**Single-tenant, one stack per company.** Each customer runs their own
compose stack with their own Postgres, auth-provider credentials (Azure
app registration, Google OAuth client, etc. — see
[docs/auth.md](./auth.md)), Twilio number, and keys — there is no shared
multi-tenant deployment. Per-company configuration is entirely `.env`
(never committed) plus a mounted `/branding` directory; nothing about a
given customer's identity lives in code. `.env.production.example` is the
committed template operators copy
and fill in.

**One image, two run modes.** `Dockerfile` builds a single multi-stage
image with the full `node_modules` tree and `src/` present in the runtime
stage (deliberately not Next.js's standalone output — see Section 10). The
`web` service runs it with the image's default `CMD`
(`/entrypoint-web.sh` → `next start`); the `worker` service runs the same
image with `command: ["npx", "tsx", "src/worker.ts"]`.

**TLS is operator-provided.** `web` publishes plain HTTP on `${WEB_BIND:-
127.0.0.1:3000}` — loopback by default — for the operator's own
TLS-terminating reverse proxy to reach. No proxy container ships in
`docker-compose.prod.yml`.

**Sandbox and prod are separate compose files.** `docker-compose.dev.yml`
runs bare Postgres (`localhost:5433`) and Redis (`localhost:6380`) for
local development against `npm run dev` / `npm run worker:dev` — no app
containers, no volumes for receipts/banking/archives, no backup sidecar.
`docker-compose.prod.yml` is the full stack: `web`, `worker`, `postgres`,
`redis`, and `backup`, all containerized with named volumes and
healthchecks.

**Volumes map** (from `docker-compose.prod.yml`):

| Volume | Container path | Purpose |
| --- | --- | --- |
| `pgdata` | `/var/lib/postgresql/data` | Postgres data directory |
| `redisdata` | `/data` (redis) | Redis AOF persistence |
| `receipts` | `/data/receipts` | Receipt images |
| `banking` | `/data/banking` | Void-cheque images |
| `archives` | `/data/archives` | Yearly archive bundle zips |
| `branding-overrides` | `/data/branding-overrides` | Admin-uploaded skin assets |
| `${BRANDING_HOST_DIR:-./branding}` (bind mount, read-only) | `/branding` | File-based branding default/fallback |
| `backups` | `/backups` | `age`-encrypted nightly Postgres dumps (backup sidecar only) |

**Build & ship.** The image is built on the operator's own machine with
`docker buildx build --platform linux/amd64` and moved to the prod server
via `docker save`/`docker load` (no registry assumed). Prisma migrations
run automatically on `web` container start via `prisma migrate deploy`.

### Load handling and capacity posture

The design point is a single company's expense volume — hundreds of
employees, thousands of receipts a year — on one adequately sized host.
Load is handled by shape, not by horizontal scale:

- **Heavy work never runs in a request.** Uploads return as soon as the
  file is stored; scanning, FX lookups, email/SMS sends, mailbox polling,
  and archive builds all run in the worker via BullMQ with per-queue
  retry policies (see section 6). Web requests stay short.
- **Worker concurrency is deliberate:** two concurrent jobs per queue,
  except `poll-inbox`, which is pinned to one so mailbox polls can never
  overlap (`workerConcurrency` in `src/lib/queue.ts`).
- **Queries are bounded by construction.** Finance ranges wider than
  366 days are rejected with a 400 (never silently truncated), with a
  year-to-date default when no range is given (`parseFinanceFilters`);
  rollups
  are top-N, and list endpoints cap their row counts — there is no
  code path that scans all-time data on request.
- **Inputs are bounded too:** uploads cap at `MAX_UPLOAD_MB` (enforced
  in the app and again at the operator proxy), and images are downscaled
  to a 2576px max edge at intake, which also bounds scan and archive
  costs downstream.
- **Scaling posture:** scale vertically first — the stack is one compose
  file on one host. The web tier is stateless (JWT session cookies, no
  server session store), but the data volumes are host-local and the
  worker is intentionally single-instance (poll serialization, job
  scheduler), so multi-node scale-out is out of scope by design; a
  client that outgrows a large single host is a re-architecture
  conversation, not a config change.

## 4. Identity & authorization

**Sign-in is pluggable, not Entra-only.** `buildProviders()`
(`src/auth.config.ts`) assembles the Auth.js provider list from env at
call time: Microsoft Entra ID (`AUTH_MICROSOFT_ENTRA_ID_ID` / `_SECRET` /
`_ISSUER`), Google (`AUTH_GOOGLE_ID` / `_SECRET`), a generic OIDC provider
for Okta/Auth0/Keycloak/etc. (`AUTH_OIDC_ISSUER` / `_ID` / `_SECRET` /
`_NAME`), and email+password (`AUTH_PASSWORD_ENABLED`, on unless set to
`0`) can each be turned on independently — the `/login` page
(`configuredProviders()`) only ever renders the ones whose env vars are
actually set. The full provider matrix, access-gate rules, and worked
recipes live in [docs/auth.md](./auth.md); this section covers the
architecture underneath it. Entra's issuer URL
(`https://login.microsoftonline.com/<TENANT_ID>/v2.0`) pins that specific
provider to one Azure tenant when it's the provider in use.

**Access gate + provisioning.** Every OAuth sign-in (Entra, Google, OIDC)
is checked by `isOAuthSignInAllowed` (`src/lib/auth/access-gate.ts`)
*before* an account is created or linked, deny-by-default: the email must
be provider-verified (`email_verified === true`; Entra doesn't emit that
claim, so a successfully-authenticated tenant account is treated as
verified instead), **and** either its domain is in the comma-separated
`ALLOWED_EMAIL_DOMAINS` env list or a `User` row already exists for that
exact email (the pre-provisioned/invite path — an admin creates the row
ahead of time via **Admin → Users**, typically so the person can be
assigned as someone's approver before they've ever logged in). A sign-in
that fails the gate is redirected to `/login?error=AccessDenied` and never
touches the database. A sign-in that passes flows into
`resolveOrProvisionUser` (`src/lib/auth/provision.ts`), which resolves an
`AuthIdentity` row (`provider` + `subject`, unique together) to a `User`:
reuses it if the identity is already linked; links it to an existing
`User` found by email (one person, one account, even across providers —
a pre-provisioned or password-only account gains a new sign-in method
rather than a duplicate user); or creates a fresh `User` (promoted
straight to `ADMIN` if the email is in the comma-separated `ADMIN_EMAILS`
bootstrap list). Email+password sign-in is verified separately
(`src/lib/auth/password-login.ts`) against `User.passwordHash`
(argon2id) and does not go through the OAuth gate. See
[docs/auth.md](./auth.md) for the full rules, including the first-admin
bootstrap path for email+password-only installs.

**Dev bypass and its production kill-switch.** `isDevBypassEnabled()`
(`src/auth.config.ts`) requires **both** `AUTH_DEV_BYPASS=1` **and**
`NODE_ENV !== "production"` before registering the `dev-bypass` Credentials
provider at all — a production build cannot enable it through
misconfiguration of `AUTH_DEV_BYPASS` alone, since `NODE_ENV` is baked in at
build/runtime by the Dockerfile/compose setup. The bypass never creates
users; it only resolves an existing user by email.

**Session role freshness.** Sessions use the JWT strategy, but role is not
trusted from the token: the `session` callback in `src/auth.ts` re-reads
`role` from the database on every session check, so a promotion or
demotion (or a role change from the admin last-admin guard below) takes
effect on the user's very next request without requiring re-login.

**Roles.** The `Role` enum (`prisma/schema.prisma`) has four values:
`EMPLOYEE`, `FINANCE`, `ADMIN`, `AUDITOR`.

**Section access.** `SECTION_ROLES` (`src/lib/authz.ts`), verbatim:

| Section | Roles |
| --- | --- |
| `expenses` | EMPLOYEE, FINANCE, ADMIN, AUDITOR |
| `reports` | EMPLOYEE, FINANCE, ADMIN, AUDITOR |
| `approvals` | EMPLOYEE, FINANCE, ADMIN |
| `finance` | FINANCE, ADMIN |
| `admin` | ADMIN |
| `audit` | AUDITOR, FINANCE, ADMIN |

`approvals` is further gated in the UI and the page itself by whether the
signed-in user actually has direct reports. `AUDITOR` is deliberately
excluded from `approvals`/`finance`/`admin`: an auditor never decides,
exports, pays, or administers anything.

**Core helpers** (`src/lib/authz.ts`): `canAccess(role, section)` checks a
role against `SECTION_ROLES`. `requireUser()` reads the session and
redirects to `/login` if there isn't one. `requireRole(...roles)` calls
`requireUser()` and then throws `ForbiddenError` if the user's role isn't
in the allowed list — used at the top of gated pages/routes.

**Last-admin guard.** `updateUserAdmin` (`src/lib/admin-users.ts`) refuses
to demote a user's role away from `ADMIN` if they are the only remaining
admin (`cannot demote the last admin`), and audits every admin update
(`user.admin_update`) in the same transaction as the role/manager change.

**Per-resource access helpers**, each returning a boolean a caller maps to
404 (never 403) on failure so a raw resource ID can't be used to probe
existence: `canAccessReceipt(ownerId, actor)`
(`src/lib/receipt-files.ts`) — owner, or FINANCE/ADMIN.
`canAccessReceiptAsApprover(actor, receipt)` — the receipt's resolved
approver (owner's manager, or the FINANCE fallback for manager-less
owners), only for a receipt already filed on a report.
`canAccessReceiptAsAuditor(actor, receipt)` — AUDITOR only, and only for a
receipt attached to a report that has already reached `APPROVED` or
`REJECTED`; unfiled or still-in-progress receipts stay out of an auditor's
reach even with a raw receipt ID. `canAccessBanking(ownerId, actor)`
(`src/lib/banking.ts`) — owner, or FINANCE/ADMIN; the same contract as
`canAccessReceipt`, and never granted to AUDITOR.

**Rule-conditional decide rights.** `canDecide` (`src/lib/approvals.ts`)
normally grants decide rights only to a report's resolved approver, but
when Finance has turned on the `escalationDays` setting from
`/finance/rules` (FINANCE/ADMIN-gated, via the dedicated
`/api/finance/rules` route rather than the ADMIN-only admin settings
route) it additionally lets any non-owner `FINANCE` user decide a report
that has sat `SUBMITTED` for that many days, without removing the
manager's own rights.

## 5. Data model

The data model's core relational clusters are drawn separately below so the
relationship lines stay readable (`User` appears in the first two clusters —
it is the same model). The diagrams are a curated view of the central
records; the annotated list further down documents all 22 models,
including the auth (`AuthIdentity`, `PasswordSetToken`, `UserEmail`),
live-accounting (`AccountingConnection`, `AccountingExportRef`), and
Postgres-queue (`Job`) tables.

**People, access, and system records:**

```mermaid
erDiagram
    User {
        string id PK
        string email
        Role role
        string managerId FK
    }
    AuditLog {
        string id PK
        string actorId FK
        string action
    }
    BankingInfo {
        string id PK
        string userId FK
    }
    ArchiveBundle {
        string id PK
        int year
        int version
        string requestedById FK
    }
    Department {
        string id PK
        string code
        string name
    }
    User ||--o{ User : manages
    User ||--o| BankingInfo : has
    User o|--o{ AuditLog : "acts as (nullable)"
    User ||--o{ ArchiveBundle : requests
    User }o--o| Department : "belongs to (nullable)"
```

**Receipts and reports (the expense core):**

```mermaid
erDiagram
    User {
        string id PK
    }
    Receipt {
        string id PK
        string ownerId FK
        ReceiptSource source
        ScanStatus scanStatus
        string reportId FK
        string tripId FK
    }
    ExpenseReport {
        string id PK
        string ownerId FK
        ReportStatus status
        string paidById FK
    }
    ReceiptLineItem {
        string id PK
        string receiptId FK
        string categoryId FK
    }
    ReceiptTax {
        string id PK
        string receiptId FK
        TaxType type
    }
    Trip {
        string id PK
        string ownerId FK
        string name
    }
    Category {
        string id PK
        string name
    }
    Entity {
        string id PK
        string code
        boolean isDefault
    }
    User ||--o{ Receipt : owns
    User ||--o{ ExpenseReport : owns
    User ||--o{ Trip : owns
    User |o--o{ ExpenseReport : "marks paid"
    Receipt }o--o| ExpenseReport : "filed into"
    Receipt ||--o{ ReceiptLineItem : has
    Receipt ||--o{ ReceiptTax : has
    Receipt }o--o| Trip : "tagged to"
    Receipt }o--o| Category : "suggested category"
    Receipt }o--o| Category : "final category"
    ReceiptLineItem }o--o| Category : categorized
    Receipt }o--|| Entity : "coded to"
```

**Standalone tables (no declared foreign keys):**

```mermaid
erDiagram
    FxRate {
        string id PK
        string date
        string fromCurrency
        string toCurrency
    }
    InboundEmail {
        string id PK
        string messageId
        InboundEmailStatus status
    }
    PhoneVerification {
        string id PK
        string userId
    }
    AppSetting {
        string key PK
        string value
    }
```

`FxRate`, `AuditLog`, `InboundEmail`, `PhoneVerification`, and `AppSetting`
carry no Prisma-declared foreign keys into the rest of the graph (`AuditLog`
excepted, whose `actorId` optionally points at `User`) — they're shown
above without further relationship lines. `PhoneVerification.userId` is a
plain string field, not a declared Prisma relation: it references `User.id`
by application convention only, with no DB-level foreign-key constraint.

This is the authoritative model list at HEAD — 22 models, verified against
`prisma/schema.prisma` directly (not assumed from any planning document).

**User.** One row per person, identity-provider-agnostic: role, manager
(self-relation), verified phone, theme preference, and an optional
department (the Sage `DEPT_ID` dimension — empty is allowed and never
blocks an export). Sign-in identity lives in the separate `AuthIdentity`
table (one row per linked provider) plus an optional `passwordHash` —
see Section 4 and [docs/auth.md](./auth.md) for the pluggable
Entra/Google/OIDC/password model.

**Receipt.** The core unit of intake: an uploaded/texted/emailed image,
its scan status and extracted fields (merchant, jurisdiction, currency,
total), suggested vs. final category, FX conversion fields, a required
entity (the Sage `LOCATION_ID` dimension, stamped to the default entity
at every intake path and reassignable by finance/admin), and an
optional link into a report and/or trip. `source` records how it arrived
(`WEB`, `SMS`, `EMAIL`).

**ReceiptLineItem.** One row per line on a receipt, each with its own
Claude-suggested, user-editable category.

**ReceiptTax.** One row per tax component on a receipt (GST, HST, PST,
QST, US sales tax, VAT, or other), with a reclaimability flag and both
original-currency and CAD amounts.

**ExpenseReport.** A submittable bundle of receipts with a status
lifecycle (`DRAFT` → `SUBMITTED` → `APPROVED`/`REJECTED`), plus
accounting-export (`exportedAt`) and paid-tracking timestamps, and nullable
first-approval fields
(`firstApprovedById/At`) used by the dual-approval rule — set while a
report over the `dualApproveThresholdCad` setting awaits its second,
distinct approval. Owners may delete a non-`APPROVED` report (receipts
detach, deletion audited); `APPROVED` reports are permanent.

**Trip.** An owner-scoped grouping (Plan 22): name (unique per owner, not
globally — two people can each have a trip called "Vegas"), destination,
date range. Referenced only by `Receipt.tripId`; `ExpenseReport` carries
no trip of its own, so a report groups by whatever trips its receipts
happen to reference. Never rendered by its bare name — every surface
derives a `<year> <email-local-part> : <name>` label at render time
(`src/lib/trip-label.ts`) so same-named trips from different owners stay
distinguishable.

**Category.** Admin/finance-maintained expense categories; the
description is fed into the Claude scan prompt to improve auto-assignment,
and `glCode` (formerly `sageCode`) is the GL/account code an accounting
export writes for that category — see
[`docs/accounting-export.md`](./accounting-export.md) (accounting export
is a pluggable adapter model — Sage Intacct, a configurable CSV, and
presets for a few other products — not Sage-only).

**Entity.** A corporate entity (admin-managed in Admin → Sage
dimensions): unique name and code (the Sage `LOCATION_ID`), an active
flag, and `isDefault`. Exactly one default exists at a time —
server-enforced by an atomic flip in `src/lib/dimensions.ts` plus a raw
partial unique index (`WHERE "isDefault" = true`) as the race backstop;
an inactive entity can be neither the default nor exported.

**Department.** A Sage `DEPT_ID` dimension row (admin-managed alongside
entities): unique code, name, active flag. Users optionally belong to
one; the export reads it through the receipt's owner.

**FxRate.** A cache of `(date, fromCurrency, toCurrency) → rate` so a
given day's rate is fetched from the provider once and reused.

**AuditLog.** The append-only audit trail: actor (nullable, for
unauthenticated rejections), action string, target type/id, and a JSON
detail blob.

**InboundEmail.** A dedupe row per polled O365 mailbox message, keyed
uniquely on `messageId` (Graph's `internetMessageId`), used only by the
mailbox-polling intake path (Section 6/7) — the SMTP fallback path has no
equivalent table.

**PhoneVerification.** Short-lived SMS verification codes for linking a
phone number to a user.

**AppSetting.** A free-form, allow-listed key/value store (QC-registration
toggle, brand color overrides, approval-rule values, `activeExportTarget` +
`exportConfig` for the accounting-export adapter model — see
[`docs/accounting-export.md`](./accounting-export.md)). The legacy
`sageLocationId`/`sageDeptId` keys are gone — the
`settings_export_config` migration folded their values into
`exportConfig["sage-intacct"].locationId`/`.deptId` (reserved/inert
fields, not currently used for export — see the per-receipt Entity /
per-user Department dimensions above) and deleted the old rows; they're
absent from `SETTINGS_KEYS` in `src/lib/settings.ts`.

**ArchiveBundle.** One immutable, versioned row per `(year, version)`
yearly audit-package build; regenerating a year inserts the next version
rather than overwriting.

**BankingInfo.** One row per user holding a cheque image path and
AES-256-GCM-encrypted transit/institution/account numbers for direct
deposit.

**AuthIdentity.** One row per linked sign-in provider for a user
(`provider` + provider `subject`) — the pluggable-auth join table for
Entra/Google/generic OIDC. Password sign-in needs no row here (it uses the
user's optional `passwordHash` instead). See Section 4 and
[docs/auth.md](./auth.md).

**PasswordSetToken.** A single-use, time-limited set/forgot-password token,
stored sha256-at-rest and consumed atomically when the user sets their
password — issued by an admin invite or a forgot-password request.

**UserEmail.** Additional verified email addresses linked to a user beyond
their primary, used to match inbound (email-to-inbox) receipts and SSO
identities to the right owner.

**AccountingConnection.** One row per connected **live** accounting
provider (`provider` + `realmId`/account id), holding AES-256-GCM-encrypted
OAuth tokens (or, for Sage Intacct, session credentials), a status, and a
friendly org/account label — the store the QuickBooks Online / Xero / Sage
Intacct / NetSuite live connectors authenticate through
(`@@unique([provider, realmId])`). See
[`docs/accounting-export.md`](./accounting-export.md).

**AccountingExportRef.** One row per posted document in a live accounting
system: the report, provider, external record id/type, and a `subGroup`
(empty `""` for the single-document connectors; the NetSuite subsidiary id
when one report posts as several Vendor Bills). Keyed
`@@unique([reportId, provider, subGroup])` — this is what makes a live
export idempotent and voidable.

**Job.** The durable Postgres-backed queue row used on the no-Redis path
(`QUEUE_DRIVER=postgres`): queue name, JSON payload, state, attempt count,
and `runAt`, claimed with `SELECT … FOR UPDATE SKIP LOCKED`. The
BullMQ/Redis driver never touches it — see Section 6.

## 6. Async architecture

All background work runs through BullMQ queues on Redis. Queue names,
producers, consumers, and retry policy (`src/lib/queue.ts`, verbatim
`JobsOptions`):

| Queue | Producer | Consumer | Retry policy |
| --- | --- | --- | --- |
| `scan-receipt` | `createReceiptFromUpload` (`receipt-files.ts`), every intake path (web upload, SMS, email) | `src/jobs/scan-receipt.ts` | `attempts: 3`, exponential backoff, 5000ms |
| `fetch-fx-rate` | `enqueueFetchFxRate` call sites: post-scan in `scan-receipt.ts`, and `receipts.ts` on an edit that changes FX-relevant fields | `src/jobs/fetch-fx-rate.ts` → `applyFxToReceipt` | `attempts: 5`, exponential backoff, 30000ms |
| `send-email` | `reports.ts` (`report-submitted`), `approvals.ts` (`report-decided`) | `src/jobs/send-email.ts` | `attempts: 5`, exponential backoff, 30000ms |
| `send-notification` | `scan-receipt.ts` job, after a scan completes | `src/jobs/send-notification.ts` (SMS via Twilio for `SMS`-sourced receipts, email via SMTP2Go for `EMAIL`-sourced) | `attempts: 3`, exponential backoff, 15000ms |
| `build-archive` | `requestArchive` (`archive.ts`) | `src/jobs/build-archive.ts` → `buildArchiveBundle` | `attempts: 2`, exponential backoff, 30000ms (kept low — a hard failure won't self-heal) |
| `poll-inbox` | Repeatable scheduler only (see below) | `src/jobs/poll-inbox.ts` → `pollMailbox` | No `attempts`/`backoff` — a missed poll is superseded by the next scheduled tick |

**The `poll-inbox` scheduler.** A single BullMQ Job Scheduler (v5
`upsertJobScheduler` API), fixed id `poll-inbox-scheduler`, upserted on
every worker boot when `EMAIL_POLL_ENABLED=1` at an interval of
`EMAIL_POLL_INTERVAL_SEC` seconds (default 60, invalid/non-positive values
fall back to 60 with a logged warning). When the flag is off, the worker
removes any existing scheduler on boot instead — flipping the env variable
and restarting is enough to fully enable or disable polling.
`workerConcurrency("poll-inbox")` is pinned to 1: `pollMailbox()` dedupes
via a single `InboundEmail` row per message, and two concurrent runs would
race on that dedupe insert.

**Enqueue-after-commit.** The established pattern (named in `archive.ts`'s
comments, followed in `reports.ts` and `receipt-files.ts`) is to commit the
DB transaction that represents the state change first, then enqueue the
follow-on job — never enqueue from inside the transaction. A queue-enqueue
failure after a successful commit (e.g. Redis is briefly down) is treated
as best-effort and logged/audited (`email.failed`) rather than failing the
request, since the primary state change already succeeded.

**Worker boot sequence** (`src/worker.ts`):

1. Import every job module under `src/jobs/` — each self-registers its
   handler into a shared processor registry on import.
2. For every registered `(queueName, handler)` pair, create a BullMQ
   `Worker` with concurrency from `workerConcurrency(queueName)` (1 for
   `poll-inbox`, 2 for everything else), wired to log `failed`/`error`
   events.
3. If `SMTP_INBOUND_ENABLED=1`, start the inbound SMTP fallback listener
   (`startInboundSmtp`) on `SMTP_INBOUND_PORT` (default 2525). This is the
   gate that keeps the non-default SMTP receiver dormant unless a deployment
   explicitly opts in.
4. In an async IIFE (no top-level `await` — the worker runs as CJS via
   `tsx`): if `EMAIL_POLL_ENABLED=1`, upsert the poll-inbox scheduler at the
   resolved interval; otherwise remove any existing scheduler. This
   converges to exactly one scheduler or zero on every boot, regardless of
   which way the env flipped since the last restart.
5. `SIGINT`/`SIGTERM` close every BullMQ worker (and the inbound SMTP
   listener, if running) before exiting.

## 7. External integrations

### Authentication providers (auth)

Interactive login is pluggable — see [docs/auth.md](./auth.md) for the
full provider matrix (Entra ID, Google, generic OIDC, email+password),
the deny-by-default access gate, and configuration recipes. Failure: a
user simply cannot sign in; there is no fallback in production (only the
dev-bypass Credentials provider, gated as described in Section 4).

**Worked example: Entra ID.** Auth.js's `MicrosoftEntraID` provider
handles interactive login; the issuer URL pins the app to one Azure
tenant. Env: `AUTH_MICROSOFT_ENTRA_ID_ID`, `AUTH_MICROSOFT_ENTRA_ID_SECRET`,
`AUTH_MICROSOFT_ENTRA_ID_ISSUER`. The same app registration's
client-credentials grant (against
`login.microsoftonline.com/<tenant>/oauth2/v2.0/token`) is reused by the
worker for Graph access (below) — no second Azure app registration is
needed. See [docs/deploy/setup-azure.md](./deploy/setup-azure.md) for the
step-by-step app-registration walkthrough.

### Microsoft Graph (mailbox intake)

`src/lib/graph.ts` is a minimal app-only Graph REST client (plain `fetch`,
no SDK) used exclusively by the `poll-inbox` mailbox poller
(`src/lib/mailbox-poll.ts`). It requires the `Mail.Read` and
`Mail.ReadWrite` **Application** permissions, admin-consented, and — per
the recorded decision below — scoped to only the receipts mailbox via an
Exchange **Application Access Policy**, since unscoped application mail
permissions would grant tenant-wide mailbox access. Env: `RECEIPTS_MAILBOX`
(the shared mailbox address), `EMAIL_POLL_ENABLED`,
`EMAIL_POLL_INTERVAL_SEC`. Failure: `graphEnabled()` returns false if any
required piece (mailbox, credentials, or a parseable tenant id) is missing,
in which case `pollMailbox()` no-ops (`{0,0,0}`) and logs one warning per
process naming which piece is missing (never a secret value); a per-message
Graph failure during a poll is logged and does not abort the rest of the
batch; access tokens are cached and refreshed 5 minutes before expiry, with
a single forced-refresh retry on a 401.

### Anthropic (scan)

`src/lib/scan/scanner.ts` calls the Claude Messages API with the receipt
image/PDF and the active category list. Env: `CLAUDE_SCAN_MODEL` (default
`claude-opus-5`), `ANTHROPIC_API_KEY`. Structured output is enforced via
`zodOutputFormat(extractionSchema)` (`output_config.effort: "low"`).
Retry-with-feedback: if the first response doesn't parse against the
schema, a second attempt is made with an explicit message describing that
the previous output didn't match and to follow the schema exactly. Refusal
handling: a `stop_reason === "refusal"` response throws a dedicated
`ScanRefusedError` rather than being treated as a parse failure. Both of
these are independent of, and happen before, the outer `scan-receipt`
queue's own transport-level retry (`attempts: 3`).

### FX providers

`src/lib/fx/index.ts` selects a provider via `FX_PROVIDER`
(`freecurrencyapi` is the default; `xe` and `oanda` remain selectable
adapters implementing the same `FxProvider` interface). Env:
`FREECURRENCY_API_KEY`, or `XE_API_ID`/`XE_API_KEY`, or `OANDA_API_KEY`
depending on the selection. Rates are cached per `(date, fromCurrency,
toCurrency)` in `FxRate` so a given day/pair is only fetched once. Failure:
the provider call throws, the `fetch-fx-rate` job retries (`attempts: 5`,
30s exponential backoff), and the receipt has no `homeAmount` until it
resolves — a manual FX rate override is available and audited
(`fx.manual_override`).

### Twilio (webhook signature model, fail-closed)

Inbound: `POST /api/twilio/inbound` validates the `X-Twilio-Signature`
header via Twilio's `validateRequest(authToken, signature, url, params)`
against `TWILIO_AUTH_TOKEN` and the exact `APP_URL`-derived callback URL.
If `TWILIO_AUTH_TOKEN` is unset, the route returns 503 immediately
**without** attempting validation — an empty token would otherwise turn
`validateRequest` into an HMAC over a publicly-known (empty) key, which
anyone could forge, so this is a fail-closed config gap, not a fail-open
signature check. Outbound: `sendSms()` (`src/lib/sms.ts`) keyless-skips
(logs and returns `{ skipped: true }`) when `TWILIO_ACCOUNT_SID`/
`TWILIO_AUTH_TOKEN` are unset, so the pipeline still runs in dev without
Twilio configured.

### SMTP2Go (outbound, keyless-skip)

`src/lib/email/smtp2go.ts` sends transactional email (report-submitted/
decided notifications, receipt-scanned confirmations) via SMTP2Go's HTTP
API. Env: `SMTP2GO_API_KEY`, `EMAIL_FROM`. Same keyless-skip convention as
Twilio: without an API key, `sendEmail()` logs and returns `{ skipped:
true }` rather than calling out, so the pipeline works in dev. In
production a send failure throws, and the `send-email`/`send-notification`
queue jobs retry per their table entries above.

## 8. Security architecture

Security is layered from the network inward:

- **TLS** is operator-provided (Section 3) — the app itself never
  terminates HTTPS.
- **Session auth**: Auth.js JWT sessions; every gated page/route calls
  `requireUser()` (redirect to `/login` if unauthenticated) or
  `requireRole(...)` (throws `ForbiddenError` if the session's DB-fresh
  role isn't allowed).
- **Role gates**: `canAccess(role, section)` against the verbatim
  `SECTION_ROLES` table in Section 4.
- **Per-resource checks**: `canAccessReceipt`,
  `canAccessReceiptAsApprover`, `canAccessReceiptAsAuditor`, and
  `canAccessBanking` (Section 4), each mapping a denied check to 404 so
  resource existence isn't leaked.
- **Field-level AES-256-GCM** (`src/lib/crypto.ts`): `BankingInfo`'s
  transit/institution/account numbers are encrypted at the application
  layer before ever reaching Postgres, stored as an `iv:tag:ciphertext`
  base64 triple. Key custody: `APP_ENCRYPTION_KEY` is a 32-byte,
  base64-encoded key (`openssl rand -base64 32`), required at runtime
  (`encryptField`/`decryptField` throw if it's unset or the wrong length),
  never committed, and left empty in `.env.production.example`.
  Decryption happens only in authorized GET paths (owner profile view,
  finance banking list) — plaintext and ciphertext are never logged.
- **Disk encryption requirement**: because Postgres data, receipt/cheque
  images, and banking ciphertext all land on the server's disk, full-disk
  or volume encryption is a required, verified precondition of the runbook
  before first deploy — not something the app enforces itself.
- **Age-encrypted backups**: `deploy/backup/backup.sh` pipes `pg_dump`
  straight through `age -r "$BACKUP_AGE_RECIPIENT"` (an `age` public key;
  the matching private key is kept off the server) before writing to disk,
  under `set -euo pipefail` so a failed dump can't produce a corrupt
  "successful" backup; retention keeps the newest `BACKUP_KEEP` (default
  30) files. Only Postgres is covered by this mechanism — the
  receipts/banking/archives volumes rely on server disk encryption, and
  archive bundles are meant to be copied off-server separately per the
  runbook.
- **Upload hardening**: every accepted image type is unconditionally
  re-encoded through `sharp` (rebuilt from decoded pixel data, so no
  trailing payload appended past a valid header can survive), ICO
  favicons are checked against their real magic bytes
  (`isValidIco`) rather than trusted by declared content type, the
  unauthenticated public branding-assets route
  (`src/app/branding-assets/[asset]/route.ts`) sets
  `X-Content-Type-Options: nosniff`, and SVG is never an accepted upload
  type anywhere (absent from both the receipt/cheque `ALLOWED` type map
  and the branding-asset `isAllowedType` check) since a stored SVG is a
  script vector.
- **Inbound-email trust model**: the default mailbox-polling path relies
  on O365's own anti-spam/anti-spoof filtering to gate what even reaches
  the shared mailbox, plus an app-level case-insensitive sender match
  against `User.email`. The non-default SMTP fallback path has no O365
  filtering in front of it, so it additionally runs its own
  DMARC-pass-or-aligned-DKIM-or-aligned-SPF gate
  (`evaluateInboundAuth`, `src/lib/email-inbound.ts`) before the same
  sender match — bypassable only via `INBOUND_EMAIL_ALLOW_UNAUTHENTICATED`
  (default `0`, intended for dev/test).
- **Webhook signature validation**: see Twilio in Section 7 — fails
  closed (503) rather than accepting an unsigned request.
- **Audit log**: `AuditLog` records actor (nullable for unauthenticated
  rejections), action, target type/id, and a JSON detail blob. Entries
  that pair with a database state change are written in the *same* Prisma
  `$transaction` as that change — e.g. `report.submit` in `reports.ts`,
  `user.admin_update` in `admin-users.ts`, `archive.generate` in
  `archive.ts` — so the audit trail and the state change succeed or fail
  together. Entries for actions with no paired DB row (e.g.
  `branding.asset_update`, which only writes a file) are inserted as a
  standalone call immediately after the action.
- **PII inventory**: receipt images (`RECEIPTS_DIR` / `receipts` volume);
  cheque images and encrypted banking numbers (`BANKING_DIR` / `banking`
  volume, plus `BankingInfo`'s ciphertext columns in Postgres); phone
  numbers (`User.phone`, E.164, unique) and short-lived SMS codes
  (`PhoneVerification`) in Postgres. Archive bundles (`ARCHIVE_DIR` /
  `archives` volume) duplicate that year's receipt images plus
  report/receipt/audit CSVs. All of it lives on the same
  disk-encryption-required server; only Postgres also has the
  `age`-encrypted backup copy described above.

## 9. Frontend architecture

**App Router layout structure.** The root layout (`src/app/layout.tsx`,
`export const dynamic = "force-dynamic"`) injects brand CSS variables and
the `data-theme` attribute, then wraps everything. Authenticated sections
(expenses, reports, approvals, finance, admin, audit, profile) live under a
`(app)` route group with its own layout; `/login` and
`/branding-assets/[asset]` render outside that group since they don't
require (or, for branding assets, don't have) a session.

**Server vs. client split.** Pages and layouts are async server
components that call `requireUser()`/`requireRole()` and read data directly
via Prisma — no client-side data-fetching layer for initial render.
Interactive pieces (forms, the theme toggle, charts) are separate `"use
client"` components underneath; the finance dashboard's chart components
(`src/components/finance/*.tsx`) are a clear example, rendering
`recharts` client-side over server-fetched data.

**Branding/theming.** `getBranding()` (`src/lib/branding.ts`) layers three
sources: `theme.json` under `BRANDING_DIR` (file-based defaults/fallback,
read at container start), then `AppSetting` brand color keys
(`brandPrimary`, `brandPrimaryForeground`, `brandAccent`, `brandSurface`,
set from the admin Branding page) on top wherever set, with admin-uploaded
image assets served from `BRANDING_OVERRIDES_DIR` taking precedence over
the mounted `BRANDING_DIR` for logo/favicon/login-background files. The
result is injected as CSS custom properties (`--brand-primary`, etc.) in
the root layout's `<style>` tag, which Tailwind utility classes consume.

**Dark-mode token system.** `User.themePreference` (`SYSTEM` | `LIGHT` |
`DARK`, default `SYSTEM`) is read server-side per request
(`getSessionThemePreference`, React `cache()`d) and set as `<html
data-theme>`. `globals.css` keys its dark tokens off
`:root:not([data-theme="light"])` (so `SYSTEM` follows the OS media query)
and `:root[data-theme="dark"]` (forced dark regardless of OS), with an
`@media print` block that pins everything light-on-paper no matter which
theme is active, so printed/PDF executive reports are always legible on
paper.

**Chart rules.** Finance dashboard charts deliberately use a single hue
(`--chart-1`, tied to `--brand-link`) rather than a categorical palette —
identity lives in axis labels/tooltips, not color, per the recorded "single
measure, single hue" constraint (`SpendBarChart.tsx`, `TrendChart.tsx`).
Chrome that shouldn't appear in a printed view (filter controls, buttons)
is tagged with a shared `.no-print` utility class, toggled via
`window.print()` from the finance dashboard and ITC report; the person
view has the same `.no-print` tagging and prints correctly via the
browser's own print command.

## 10. Key design decisions

| Decision | Alternatives considered | Why |
| --- | --- | --- |
| Single-tenant: one stack per company | Shared multi-tenant deployment | Spec: "Single-tenant: one deployment per company. Each company runs its own stack with its own Postgres, Azure app registration, Twilio number, and keys." Isolates each customer's data, keys, and incidents completely; per-company `.env` is enough configuration surface at this scale. |
| No reverse-proxy container in the stack; TLS is operator-provided | A bundled TLS proxy (e.g. Caddy) in the compose stack | Decision 2026-07-30 (spec and Plan 6): "the stack serves plain HTTP on a local bind; the operator runs their own TLS-terminating reverse proxy in front. No Caddy." Keeps the shipped stack out of certificate management; operators already run a proxy in front of everything else. |
| Mailbox polling (O365 Graph) as the default email intake | Open inbound SMTP (port 25, MX record); third-party inbound webhooks (Mailgun/Postmark) | Decision (user, 2026-07-31): "exposing inbound port 25 is judged too risky; email-in moves to polling a dedicated O365 shared mailbox." Third-party webhooks were considered and rejected earlier (2026-07-30) "for white-label self-containment." Polling needs no MX change, no open inbound port, and no sender-DKIM prerequisite; the SMTP receiver stays in the codebase as a documented non-default fallback for future non-O365 clients. |
| Archive-and-keep: immutable yearly bundles, live DB retains all history | Purging/expiring old data out of the live database | Spec: "The live DB keeps all history (volumes are small; bounded windows protect queries)... Regeneration creates a new versioned bundle, never mutates an existing one." Retention guidance keeps bundles at least 6 years (the CRA books-and-records horizon). |
| Full-`node_modules` Docker image, not Next.js standalone output | Next.js `output: "standalone"` build | "Standalone output is deliberately avoided: the worker needs `tsx` + full `node_modules` + `src/`, and one image must serve both modes." One image has to run both `next start` and `tsx src/worker.ts`. |
| Application-layer AES-256-GCM field encryption for banking numbers | Not explicitly weighed against Postgres-native encryption (e.g. `pgcrypto`) in the recorded design docs | Spec (2026-07-30): banking numbers "are AES-256-GCM encrypted at the application layer (`APP_ENCRYPTION_KEY` env, decrypt only in authorized views)." Ciphertext at rest holds even if raw DB access is compromised without the app's key, and it adds no Postgres extension dependency to the deployable image. |
| Calendar-year audit boundary (YTD default, per-calendar-year archive bundles, auditor picks a year) | Not explicitly weighed against a rolling window in the recorded design docs | Spec: bounded finance reporting windows default to "YTD (calendar year)"; the AUDITOR section has auditors "pick a calendar year"; archive bundles are built one per calendar year. Aligns with the CRA books-and-records retention horizon cited in the archive-and-keep decision above. |
