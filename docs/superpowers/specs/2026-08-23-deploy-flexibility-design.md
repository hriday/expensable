# Deploy Flexibility — Design (Spec C)

**Status:** Design (brainstorming output) — awaiting review before `writing-plans`.

**Repo:** `expensable` (the open-source line). This is workstream **C** of the OSS program
(A config-provisioning and B pluggable-auth shipped; D polish and E accounting-exports follow).

## Goal

Let a self-hoster run expensable **without Docker and without Redis**, ideally as a single
process, while keeping today's Redis/BullMQ path intact and recommended for larger, multi-instance
installs. Concretely: a **durable Postgres-backed job queue** as the Redis-free driver, an
**embedded worker** so a bare install is one process, an **in-memory rate limiter** for the
no-Redis case, and **bare-metal/systemd + PaaS one-click** deploy artifacts.

## Architecture

Redis is used in exactly two places today: **BullMQ job queues** (`src/lib/queue.ts`,
`src/worker.ts`) and the **fixed-window rate limiter** (`src/lib/rate-limit.ts`). Both gain a
no-Redis path selected by a single boot-time determination.

The queue is refactored behind a thin **`QueueDriver`** interface with two implementations —
`BullMqDriver` (Redis, behavior byte-for-byte unchanged) and `PgDriver` (Postgres, `SELECT … FOR
UPDATE SKIP LOCKED`). The existing public seam is preserved: the `enqueue*()` helpers and
`registeredProcessors()` keep their signatures, so **every producer and consumer call-site is
untouched**; only the two files that instantiate BullMQ directly change. The `JobHandler` contract
(`src/jobs/registry.ts`) is already driver-agnostic — handlers read only `job.data`,
`job.attemptsMade`, and `job.opts?.attempts` — so no job module changes.

## Tech stack

Next.js 15 App Router, Prisma/Postgres, BullMQ (retained, Redis path), `ioredis` (retained). New
code is plain TypeScript + Prisma; no new runtime dependency. The embedded worker boots through the
existing `src/instrumentation.ts` `register()` hook.

## Global Constraints

- **No new REQUIRED env.** An existing Redis deployment sets nothing new and behaves exactly as
  today (`QUEUE_DRIVER` defaults to `auto` → `redis` when `REDIS_URL` is set).
- **BullMQ path is behavior-preserving.** The Redis driver maps to today's `JobsOptions` verbatim;
  no change to attempts/backoff/retention/scheduler semantics on the Redis path.
- **The `JobHandler` interface (`src/jobs/registry.ts`) does not change.** Both drivers construct
  the same `{ data, attemptsMade, opts:{ attempts } }` shape. No job module is edited for driver
  support.
- **`resolveSessionUser` / auth session revocation, the CSRF origin check, and rate-limit
  semantics** (from Plans 23 and the auth spec) remain in force; only the rate limiter's backing
  store may swap, never its public contract.
- **Single Redis-availability determination** drives BOTH the queue driver and the rate-limiter
  backend, so they can never disagree within one process.
- No client/DCBank data enters the repo (repo-wide `tests/unit/no-client-data.test.ts` guard).

---

## 1. Redis-availability & driver selection

A memoized boot-time function resolves the driver once:

- Env `QUEUE_DRIVER`: `redis` | `postgres` | `auto` (default `auto`).
- `auto` → `postgres` when `REDIS_URL` is unset or empty, else `redis`.
- Explicit `redis` with no `REDIS_URL` is a fatal boot error (fail-fast via `src/lib/env.ts`);
  explicit `postgres` ignores `REDIS_URL` entirely.
- The resolved driver is logged once at boot: `[queue] driver=<postgres|redis>`.

The **same resolution** (a helper `isRedisAvailable()` / `resolvedQueueDriver()`) is consumed by
`rate-limit.ts` so the limiter's backend matches the queue's.

## 2. `QueueDriver` interface

New directory `src/lib/queue/`:

```
src/lib/queue/
  driver.ts         // the QueueDriver interface + JobOpts type
  bullmq-driver.ts  // wraps today's BullMQ Queue/Worker — behavior unchanged
  pg-driver.ts      // Postgres Job table + SKIP LOCKED poller
  index.ts          // selectDriver(): memoized; env-driven per §1
```

```ts
export interface QueueDriver {
  enqueue(queue: string, data: JobData, opts: JobOpts): Promise<void>;
  process(queue: string, handler: JobHandler, concurrency: number): void;
  upsertScheduler(id: string, queue: string, everySec: number): Promise<void>;
  removeScheduler(id: string): Promise<void>;
  close(): Promise<void>;
}

export type JobOpts = {
  attempts?: number;          // default 1
  backoffMs?: number;         // base for exponential backoff; 0 = no backoff
  removeOnComplete?: number;  // retention count (BullMQ parity)
  removeOnFail?: number;      // retention count
  delayMs?: number;           // initial delay before first run
};
```

`bullmq-driver.ts` translates `JobOpts` → today's `JobsOptions`
(`{ attempts, backoff:{ type:"exponential", delay:backoffMs }, removeOnComplete, removeOnFail,
delay:delayMs }`) so the Redis path is unchanged. `src/lib/queue.ts`'s per-queue `*_OPTS` constants
move to `JobOpts` shape and are passed through both drivers, keeping the existing per-queue tuning
(scan attempts 3 / fx & email 5 / notify 3 / build-archive 2 / poll-inbox none) intact.

The existing `enqueue*()` helpers become one-liners over `selectDriver().enqueue(queue, data,
opts)`. `connectionOptions()` (the ioredis shape) is retained for the BullMQ driver and the Redis
rate limiter.

## 3. Postgres `Job` table

```prisma
enum JobState { PENDING ACTIVE COMPLETED FAILED }

model Job {
  id           String    @id @default(cuid())
  queue        String
  data         Json
  state        JobState  @default(PENDING)
  attemptsMade Int       @default(0)
  maxAttempts  Int       @default(1)
  backoffMs    Int       @default(0)
  runAt        DateTime  @default(now())   // initial delay + exponential backoff land here
  lockedAt     DateTime?
  lockedBy     String?                     // poller instance id — for crash reclaim
  lastError    String?
  createdAt    DateTime  @default(now())

  @@index([queue, state, runAt])           // the claim query's supporting index
}
```

Its own Prisma migration. `data` stores the `JobData` payload verbatim. **Retention ruling:** a job
row is **deleted on success** (the app never reads completed-job history, so `removeOnComplete` is a
no-op for the PG driver and the `COMPLETED` state exists only as a transient in-transaction marker);
`FAILED` rows are **retained for debugging up to `removeOnFail`**, then trimmed oldest-first. This
mirrors the *operationally meaningful* half of BullMQ's count-based retention without accumulating
unused completed rows.

## 4. PG driver mechanics

Per registered queue the driver runs a poll loop:

- **Claim** (single transaction):
  `SELECT id, data, "attemptsMade", "maxAttempts", "backoffMs" FROM "Job"
   WHERE queue = $1 AND state = 'PENDING' AND "runAt" <= now()
   ORDER BY "runAt" FOR UPDATE SKIP LOCKED LIMIT $2`
  where `$2 = concurrency − inflight`; claimed rows are set `state='ACTIVE', lockedAt=now(),
  lockedBy=<instanceId>` in the same transaction. `SKIP LOCKED` makes concurrent pollers (multiple
  instances, or web + external worker) safe — no row is claimed twice.
- **Run:** invoke `handler({ data, attemptsMade, opts:{ attempts: maxAttempts } })`.
- **Success:** delete the row (per the §3 retention ruling — no completed-row accumulation).
- **Failure (handler throws):** `attemptsMade += 1`; if `attemptsMade < maxAttempts` → `state=PENDING`,
  `runAt = now() + backoffMs · 2^(attemptsMade − 1)` (exponential, matching the current BullMQ
  tuning), `lockedAt/lockedBy` cleared; else `state=FAILED`, `lastError` stored, `lockedAt/lockedBy`
  cleared. This preserves the dead-letter signal handlers rely on (`send-email` / `send-notification`
  compute `isFinalAttempt` from `attemptsMade + 1 >= attempts`).
- **Stalled recovery:** a periodic sweep resets rows that are `ACTIVE` with
  `lockedAt < now() − visibilityTimeout` back to `PENDING` (reclaims jobs orphaned by a crashed
  poller). `visibilityTimeout = max(jobTimeoutMs, 5 min)` so a slow-but-alive long job (large
  archive zip, receipt OCR) is not wrongly reclaimed.
- **Poll cadence:** a short interval (default ~750 ms) with small jitter per queue. `LISTEN/NOTIFY`
  push is a later optimization (out of scope).
- **Concurrency:** honors the existing `workerConcurrency(queue)` per queue.
- **Instance id:** a per-process random id (`lockedBy`) so stalled-reclaim and observability can
  attribute claims.

## 5. Repeatable scheduler (poll-inbox) in PG mode

BullMQ's Job Scheduler is replaced by a lightweight in-process interval owned by the active worker
(embedded or external):

- `upsertScheduler(id, queue, everySec)` starts a `setInterval` that, every `everySec`, enqueues one
  job on `queue` **only if no PENDING or ACTIVE job already exists for it** (a dedup guard query), so
  a slow tick never stacks duplicate polls.
- `removeScheduler(id)` clears the interval.
- Only the process running the worker owns the scheduler; a bare web instance in `external` mode
  never schedules. The BullMQ driver keeps using `upsertPollInboxScheduler` /
  `removePollInboxScheduler` as today (those become the BullMQ driver's `upsertScheduler` /
  `removeScheduler`).

`resolvePollIntervalSec()` and the `EMAIL_POLL_ENABLED` / `EMAIL_POLL_INTERVAL_SEC` env stay the
governing controls under both drivers.

## 6. Process model & embedded boot

- **Embedded (default, no Redis):** `src/instrumentation.ts` `register()` (already Node-runtime
  guarded via `NEXT_RUNTIME === "nodejs"`) calls a new `startEmbeddedWorker()` **when the resolved
  driver is `postgres` AND `WORKER_MODE !== "external"`**. It imports the job modules (same
  self-registration as `src/worker.ts`), calls `driver.process(queue, handler, concurrency)` for
  each registered processor, and starts the poll-inbox scheduler if `EMAIL_POLL_ENABLED=1`. Result:
  a bare install is ONE process (`next start`) serving HTTP + running jobs, with no Redis.
- **Run-once guard:** a module-level boolean prevents double-start if `register()` is invoked more
  than once; the worker never starts during `next build` (guarded by `register()`'s existing
  runtime check plus a `NODE_ENV`/phase guard).
- **External opt-out:** `WORKER_MODE=external` → `register()` skips the embedded worker; the operator
  runs `src/worker.ts`, which is updated to select the driver (works Redis **or** PG) via the same
  `selectDriver()`.
- **Redis mode:** the embedded worker never starts (driver is `redis`); `src/worker.ts` runs the
  BullMQ workers exactly as today.
- **Inbound SMTP** (`SMTP_INBOUND_ENABLED`) stays in `src/worker.ts` for the external path; when
  embedded, `startEmbeddedWorker()` starts it too (same `startInboundSmtp(port)` call), so the
  single-process install still receives inbound mail.
- **Shutdown:** `startEmbeddedWorker()` returns a stop handle registered on `SIGINT`/`SIGTERM`;
  shutdown stops the poll loops + scheduler, waits for in-flight handlers to finish (bounded), leaves
  un-run rows as `PENDING` (their `lockedAt` reclaim covers a hard kill), closes the SMTP listener,
  and calls the existing `closeEmailPdfBrowser()`.

## 7. Rate limiter no-Redis path

`src/lib/rate-limit.ts` gains an in-memory fixed-window backend selected by the same Redis-
availability signal (§1):

- A module-level `Map<string, { count: number; resetAt: number }>` implementing the same
  fixed-window logic as the Redis `INCR`/`EXPIRE` counter, with lazy expiry on read and a periodic
  sweep to bound memory.
- `checkRateLimit(key, limit, windowSeconds)` and `isRateLimited(key, limit)` keep **identical
  signatures and semantics**; only the store swaps. The Redis path is unchanged (including its
  `maxRetriesPerRequest: 1` fail-open behavior).
- In the single embedded process the in-memory map is one shared counter → correct lockout/throttle.
- **Documented caveat:** running multiple web instances **without** Redis gives per-instance limits;
  Redis remains the recommended path for multi-instance. (Not a supported hardening target here.)

## 8. Deploy artifacts

- **`docs/deploy/bare-metal.md`** — non-Docker setup: Node 22 + Postgres 16, `npm ci
  --legacy-peer-deps`, `prisma migrate deploy`, `npm run build`, `npm start`; the no-Redis env
  recipe (`QUEUE_DRIVER=auto` with no `REDIS_URL`); reverse-proxy + TLS (Caddy and nginx snippets);
  Postgres backup guidance; where logs go; how to run the optional external worker.
- **systemd units** in `deploy/systemd/`:
  - `expensable-web.service` — runs `npm start` (embedded worker by default).
  - `expensable-worker.service` — only for `WORKER_MODE=external`; runs the standalone worker.
  Both use `EnvironmentFile=`, `Restart=on-failure`, a dedicated user, and `WorkingDirectory`.
- **PaaS one-click blueprints**, each provisioning a web service + managed Postgres, **no Redis**,
  `AUTH_SECRET` generated or prompted, and `prisma migrate deploy` as a release/pre-deploy step:
  - `render.yaml` (Render Blueprint: web + Postgres).
  - Railway config (`railway.json` / `railway.toml` as the platform expects).
  - `fly.toml` (+ a `release_command` for migrations).
  - `docs/deploy/paas.md` indexes the three and states the shared shape (web + Postgres + generated
    secret + migrate-on-release).
- **Email-PDF Chromium** stays optional (already degrades to text when Chromium is absent) —
  documented in `bare-metal.md`, no code change.

## 9. Error handling

- Driver selection fails fast at boot on an impossible combination (`QUEUE_DRIVER=redis` without
  `REDIS_URL`) via `src/lib/env.ts`.
- PG claim/dispatch errors are caught per-poll-cycle and logged (`[queue:pg] …`); a transient DB
  error backs off and retries the poll, never crashes the process (parity with the worker's current
  resilience).
- Handler exceptions are the retry/backoff path (§4), never process-fatal.
- The in-memory rate limiter cannot error out; there is no fail-open branch (the store is local).

## 10. Testing

- **PG driver integration** (under the existing `test:db` Postgres, no Redis needed):
  enqueue→claim→run→complete; retry with exponential backoff then `FAILED` at exhaustion;
  `attemptsMade`/final-attempt signal reaches the handler; SKIP-LOCKED concurrency (two pollers, a
  job runs exactly once); stalled-lock reclaim after the visibility timeout; retention trimming;
  delay (`delayMs`/`runAt`) respected.
- **Scheduler:** dedup guard (a slow tick does not stack duplicate poll-inbox jobs);
  upsert/remove idempotent.
- **Driver parity:** a representative handler contract passes identically under both drivers (the
  BullMQ path exercised where Redis is available; the PG path is the default-suite path).
- **Rate limiter:** in-memory backend unit tests mirroring the Redis ones (window expiry, lockout
  after N, key isolation, sweep).
- **Embedded boot:** `startEmbeddedWorker()` starts once, is skipped under `WORKER_MODE=external`
  and under the `redis` driver, and its stop handle drains cleanly.
- **Deploy artifacts:** lint/validate the blueprints where a validator exists (e.g. `fly.toml`
  parse); a smoke checklist step that a no-Redis `npm start` boots, runs a scan job end-to-end, and
  serves `/login`.

## 11. Env vars (new)

| Var | Values | Default | Effect |
| --- | --- | --- | --- |
| `QUEUE_DRIVER` | `auto` \| `redis` \| `postgres` | `auto` | Selects the queue driver; `auto` picks `postgres` iff `REDIS_URL` is unset. |
| `WORKER_MODE` | `embedded` \| `external` | `embedded` | `embedded` runs jobs in the web process (PG driver); `external` runs `src/worker.ts` separately. |

No new **required** env. Existing Redis deployments set neither and are unaffected.

## 12. Out of scope

- `LISTEN/NOTIFY` push delivery (short-interval polling is sufficient at self-host scale).
- A jobs admin/observability UI.
- Multi-instance no-Redis rate-limit sharing (Redis is the answer there).
- Docker/Compose changes (the container path already works).
- Autoscaling / horizontal-scaling guidance beyond the SKIP-LOCKED safety note.
- Migrating an existing Redis deployment's in-flight BullMQ jobs to the PG table (drivers are chosen
  at boot; there is no live cross-driver migration).

## Open decisions (resolved in brainstorming)

1. No-Redis fidelity = **durable Postgres-backed queue** (`SELECT … FOR UPDATE SKIP LOCKED`), not
   ephemeral in-memory. ✅
2. Process model = **embedded-by-default** (web process runs the poller) with a `WORKER_MODE=external`
   opt-out. ✅
3. No-Redis rate limiter = **in-memory fixed-window** (per-process; single-process = correct). ✅
4. Deploy artifacts = **systemd/bare-metal + all three PaaS blueprints** (Render/Railway/Fly). ✅
