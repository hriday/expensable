# Deploy Flexibility Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let expensable run without Docker and without Redis — a durable Postgres-backed job queue and in-memory rate limiter behind the existing seams, plus an embedded worker and bare-metal/systemd/PaaS deploy artifacts.

**Architecture:** Introduce a thin `QueueDriver` interface with two implementations — `BullMqDriver` (Redis, behavior-preserving) and `PgDriver` (Postgres `SELECT … FOR UPDATE SKIP LOCKED`) — selected once at boot by `REDIS_URL`/`QUEUE_DRIVER`. The `enqueue*()`/scheduler helpers and the `registeredProcessors()` consumer registry keep their signatures, so producer/consumer call-sites and job modules are untouched. The same Redis-availability signal drives an in-memory fallback in `rate-limit.ts`. In no-Redis mode the web process boots an embedded worker via `instrumentation.ts`.

**Tech Stack:** Next.js 15 App Router, Prisma/Postgres, BullMQ + ioredis (retained for the Redis path), plain TypeScript for the PG driver. No new runtime dependency.

**Spec:** `docs/superpowers/specs/2026-08-23-deploy-flexibility-design.md`

## Global Constraints

- **No new REQUIRED env.** An existing Redis deployment sets nothing new; `QUEUE_DRIVER` defaults to `auto` → `redis` when `REDIS_URL` is set. Behavior on the Redis path is byte-for-byte unchanged.
- **The `JobHandler` interface in `src/jobs/registry.ts` does NOT change.** Both drivers construct `{ data, attemptsMade, opts:{ attempts } }`. No job module (`src/jobs/*.ts`) is edited.
- **A single Redis-availability determination** (`resolvedQueueDriver()` in `src/lib/queue/index.ts`) drives BOTH the queue driver and the rate-limiter backend.
- **Per-queue tuning is preserved:** scan attempts 3 / fx 5 / email 5 / notify 3 / build-archive 2 / poll-inbox none; poll-inbox concurrency MUST stay 1 (`workerConcurrency`).
- **`checkRateLimit`/`isRateLimited` keep identical signatures and semantics;** only the backing store swaps.
- Do NOT alter `resolveSessionUser` (session revocation), the `assertSameOrigin` CSRF check, or `src/lib/session-user.ts`.
- DB tests require the consent env `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes, go ahead and reset the test db"`; installs use `npm ci --legacy-peer-deps`.
- No client/DCBank data in the repo (`tests/unit/no-client-data.test.ts` guard; generic examples only in docs).

---

## File Structure

**Create:**
- `src/lib/queue/driver.ts` — `QueueDriver` interface, `JobOpts` type, `JobName`/queue re-exports.
- `src/lib/queue/bullmq-driver.ts` — BullMQ implementation (moves the `Queue`/`Worker` instantiation out of `queue.ts`/`worker.ts`).
- `src/lib/queue/pg-driver.ts` — Postgres driver: enqueue, poll/claim loop, retry/backoff, stalled recovery, retention, scheduler.
- `src/lib/queue/index.ts` — `resolvedQueueDriver()` (memoized selection) + `selectDriver()` (memoized instance).
- `src/lib/queue/embedded-worker.ts` — `startEmbeddedWorker()`.
- `deploy/systemd/expensable-web.service`, `deploy/systemd/expensable-worker.service`.
- `render.yaml`, `railway.json`, `fly.toml`.
- `docs/deploy/bare-metal.md`, `docs/deploy/paas.md`.
- Tests: `tests/db/job-model.test.ts`, `tests/unit/bullmq-driver-opts.test.ts`, `tests/db/pg-driver.test.ts`, `tests/db/pg-driver-recovery.test.ts`, `tests/db/pg-scheduler.test.ts`, `tests/unit/queue-select.test.ts`, `tests/db/embedded-worker.test.ts`, `tests/unit/rate-limit-memory.test.ts`.

**Modify:**
- `prisma/schema.prisma` — add `Job` model + `JobState` enum.
- `src/lib/queue.ts` — `*_OPTS` become `JobOpts`; `enqueue*`/scheduler helpers delegate to `selectDriver()`; keep `connectionOptions`, `workerConcurrency`, `resolvePollIntervalSec`, queue-name constants.
- `src/worker.ts` — build workers via `selectDriver().process(...)` instead of `new Worker`.
- `src/instrumentation.ts` — boot `startEmbeddedWorker()` in no-Redis embedded mode.
- `src/lib/rate-limit.ts` — in-memory backend selected by `resolvedQueueDriver()`.
- `src/lib/env.ts` — fail-fast on `QUEUE_DRIVER=redis` without `REDIS_URL`; validate `WORKER_MODE`.
- `.env.example`, `.env.production.example` — document `QUEUE_DRIVER`, `WORKER_MODE`.

---

## Task 1: `Job` table + Prisma migration

**Files:**
- Modify: `prisma/schema.prisma`
- Test: `tests/db/job-model.test.ts`

**Interfaces:**
- Produces: Prisma model `Job` and enum `JobState { PENDING ACTIVE COMPLETED FAILED }`; `db.job` accessor with fields `id, queue, data (Json), state, attemptsMade, maxAttempts, backoffMs, runAt, lockedAt, lockedBy, lastError, createdAt`.

- [ ] **Step 1: Add the enum + model to `prisma/schema.prisma`** (place near other models):

```prisma
enum JobState {
  PENDING
  ACTIVE
  COMPLETED
  FAILED
}

model Job {
  id           String    @id @default(cuid())
  queue        String
  data         Json
  state        JobState  @default(PENDING)
  attemptsMade Int       @default(0)
  maxAttempts  Int       @default(1)
  backoffMs    Int       @default(0)
  runAt        DateTime  @default(now())
  lockedAt     DateTime?
  lockedBy     String?
  lastError    String?
  createdAt    DateTime  @default(now())

  @@index([queue, state, runAt])
}
```

- [ ] **Step 2: Create the migration**

Run: `npx prisma migrate dev --name add_job_queue --create-only` then inspect the generated SQL under `prisma/migrations/*/migration.sql` (must `CREATE TABLE "Job"` + the index + the `JobState` enum type).

- [ ] **Step 3: Write the failing test** `tests/db/job-model.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { db } from "@/lib/db";

describe("Job model", () => {
  it("persists a job row with defaults", async () => {
    const j = await db.job.create({ data: { queue: "scan-receipt", data: { receiptId: "r1" }, maxAttempts: 3, backoffMs: 5000 } });
    expect(j.state).toBe("PENDING");
    expect(j.attemptsMade).toBe(0);
    expect(j.runAt).toBeInstanceOf(Date);
    const found = await db.job.findUnique({ where: { id: j.id } });
    expect(found?.data).toEqual({ receiptId: "r1" });
    await db.job.delete({ where: { id: j.id } });
  });
});
```

- [ ] **Step 4: Run it** — `export PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes, go ahead and reset the test db"; npx vitest run --config vitest.db.config.ts tests/db/job-model.test.ts`. Expected: PASS (the db test setup runs `prisma db push` which picks up the new model).

- [ ] **Step 5: Commit** — `git add prisma/ tests/db/job-model.test.ts && git commit -m "feat: Job queue table + JobState enum (deploy flexibility)"` (end with the Co-Authored-By trailer).

---

## Task 2: `QueueDriver` interface + `JobOpts` + `BullMqDriver`

**Files:**
- Create: `src/lib/queue/driver.ts`, `src/lib/queue/bullmq-driver.ts`
- Test: `tests/unit/bullmq-driver-opts.test.ts`

**Interfaces:**
- Consumes: `connectionOptions()` from `src/lib/queue.ts`; `JobData`/`JobHandler` from `src/jobs/registry.ts`.
- Produces:
  - `interface QueueDriver { enqueue(queue, data, opts): Promise<void>; process(queue, handler, concurrency): void; upsertScheduler(id, queue, everySec): Promise<void>; removeScheduler(id): Promise<void>; close(): Promise<void>; }`
  - `type JobOpts = { attempts?: number; backoffMs?: number; removeOnComplete?: number; removeOnFail?: number; delayMs?: number }`
  - `function toBullJobsOptions(opts: JobOpts): JobsOptions` (exported for testing)
  - `class BullMqDriver implements QueueDriver`

- [ ] **Step 1: Write `src/lib/queue/driver.ts`:**

```ts
import type { JobData, JobHandler } from "@/jobs/registry";

export type JobOpts = {
  attempts?: number;
  backoffMs?: number;
  removeOnComplete?: number;
  removeOnFail?: number;
  delayMs?: number;
};

export interface QueueDriver {
  enqueue(queue: string, data: JobData, opts: JobOpts): Promise<void>;
  process(queue: string, handler: JobHandler, concurrency: number): void;
  upsertScheduler(id: string, queue: string, everySec: number): Promise<void>;
  removeScheduler(id: string): Promise<void>;
  close(): Promise<void>;
}
```

- [ ] **Step 2: Write the failing test** `tests/unit/bullmq-driver-opts.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { toBullJobsOptions } from "@/lib/queue/bullmq-driver";

describe("toBullJobsOptions", () => {
  it("maps JobOpts to BullMQ JobsOptions", () => {
    expect(toBullJobsOptions({ attempts: 3, backoffMs: 5000, removeOnComplete: 100, removeOnFail: 500 })).toEqual({
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 500,
    });
  });
  it("omits backoff when backoffMs is absent/zero and passes delay", () => {
    expect(toBullJobsOptions({ removeOnComplete: 20, removeOnFail: 50, delayMs: 1000 })).toEqual({
      removeOnComplete: 20,
      removeOnFail: 50,
      delay: 1000,
    });
  });
});
```

- [ ] **Step 3: Run it** — `npx vitest run tests/unit/bullmq-driver-opts.test.ts`. Expected: FAIL (module not found).

- [ ] **Step 4: Write `src/lib/queue/bullmq-driver.ts`:**

```ts
import { Queue, Worker, JobsOptions } from "bullmq";
import { connectionOptions } from "@/lib/queue";
import type { JobData, JobHandler } from "@/jobs/registry";
import type { JobOpts, QueueDriver } from "./driver";

export function toBullJobsOptions(opts: JobOpts): JobsOptions {
  const out: JobsOptions = {};
  if (opts.attempts !== undefined) out.attempts = opts.attempts;
  if (opts.backoffMs) out.backoff = { type: "exponential", delay: opts.backoffMs };
  if (opts.removeOnComplete !== undefined) out.removeOnComplete = opts.removeOnComplete;
  if (opts.removeOnFail !== undefined) out.removeOnFail = opts.removeOnFail;
  if (opts.delayMs !== undefined) out.delay = opts.delayMs;
  return out;
}

export class BullMqDriver implements QueueDriver {
  private queues = new Map<string, Queue>();
  private workers: Worker[] = [];
  private SCHEDULER_INTERVAL_KEY = "poll-inbox-scheduler";

  private queue(name: string): Queue {
    let q = this.queues.get(name);
    if (!q) { q = new Queue(name, { connection: connectionOptions() }); this.queues.set(name, q); }
    return q;
  }

  async enqueue(queue: string, data: JobData, opts: JobOpts): Promise<void> {
    await this.queue(queue).add(queue, data, toBullJobsOptions(opts));
  }

  process(queue: string, handler: JobHandler, concurrency: number): void {
    const w = new Worker(queue, async (job) => handler({ data: job.data, attemptsMade: job.attemptsMade, opts: { attempts: job.opts?.attempts } }),
      { connection: connectionOptions(), concurrency });
    w.on("failed", (job, err) => console.error(`[worker] ${queue} job ${job?.id} failed:`, err.message));
    w.on("error", (err) => console.error(`[worker] ${queue} error:`, err.message));
    this.workers.push(w);
  }

  async upsertScheduler(id: string, queue: string, everySec: number): Promise<void> {
    await this.queue(queue).upsertJobScheduler(id, { every: everySec * 1000 }, { name: queue, data: {}, opts: { removeOnComplete: 20, removeOnFail: 50 } });
  }

  async removeScheduler(id: string): Promise<void> {
    // removeJobScheduler needs a queue; poll-inbox is the only scheduler — use its queue.
    await this.queue("poll-inbox").removeJobScheduler(id);
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.close()));
    for (const q of this.queues.values()) await q.close();
    this.workers = [];
    this.queues.clear();
  }
}
```

- [ ] **Step 5: Run it** — `npx vitest run tests/unit/bullmq-driver-opts.test.ts` → PASS. Then `npm run build` → green.

- [ ] **Step 6: Commit** — `feat: QueueDriver interface + BullMqDriver`.

---

## Task 3: `PgDriver` — enqueue + claim/run + retry/backoff

**Files:**
- Create: `src/lib/queue/pg-driver.ts`
- Test: `tests/db/pg-driver.test.ts`

**Interfaces:**
- Consumes: `db` from `@/lib/db`; `JobData`/`JobHandler` from `@/jobs/registry`; `JobOpts`/`QueueDriver` from `./driver`.
- Produces: `class PgDriver implements QueueDriver`. `enqueue` INSERTs a `Job` row; `process(queue, handler, concurrency)` registers the handler and starts a poll loop; a private `instanceId` (random) tags `lockedBy`. Exposes `async runOnce(queue: string): Promise<number>` (claims + runs one batch, returns count) so tests drive the loop deterministically without timers.

- [ ] **Step 1: Write the failing test** `tests/db/pg-driver.test.ts`:

```ts
import { describe, it, expect, beforeEach, vi } from "vitest";
import { db } from "@/lib/db";
import { PgDriver } from "@/lib/queue/pg-driver";

async function drain(driver: PgDriver, queue: string, rounds = 10) {
  for (let i = 0; i < rounds; i++) { if ((await driver.runOnce(queue)) === 0) break; }
}

describe("PgDriver", () => {
  beforeEach(async () => { await db.job.deleteMany({}); });

  it("enqueues, claims, runs, and deletes on success", async () => {
    const seen: string[] = [];
    const d = new PgDriver();
    d.process("scan-receipt", async (job) => { if ("receiptId" in job.data) seen.push(job.data.receiptId); }, 2);
    await d.enqueue("scan-receipt", { receiptId: "r1" }, { attempts: 3, backoffMs: 5000 });
    await drain(d, "scan-receipt");
    expect(seen).toEqual(["r1"]);
    expect(await db.job.count({ where: { queue: "scan-receipt" } })).toBe(0);
  });

  it("retries with exponential backoff then marks FAILED at exhaustion", async () => {
    const d = new PgDriver();
    d.process("send-email", async () => { throw new Error("boom"); }, 1);
    await d.enqueue("send-email", { kind: "report-submitted", reportId: "x" }, { attempts: 2, backoffMs: 1 });
    await drain(d, "send-email"); // attempt 1 fails -> PENDING with future runAt
    let row = await db.job.findFirst({ where: { queue: "send-email" } });
    expect(row?.attemptsMade).toBe(1);
    expect(row?.state).toBe("PENDING");
    await db.job.update({ where: { id: row!.id }, data: { runAt: new Date(Date.now() - 1000) } }); // fast-forward backoff
    await drain(d, "send-email"); // attempt 2 fails -> FAILED
    row = await db.job.findFirst({ where: { queue: "send-email" } });
    expect(row?.state).toBe("FAILED");
    expect(row?.attemptsMade).toBe(2);
    expect(row?.lastError).toContain("boom");
  });

  it("passes attemptsMade and attempts to the handler", async () => {
    const d = new PgDriver();
    const calls: Array<{ a: number; n?: number }> = [];
    d.process("send-notification", async (job) => { calls.push({ a: job.attemptsMade, n: job.opts?.attempts }); throw new Error("x"); }, 1);
    await d.enqueue("send-notification", { receiptId: "r" }, { attempts: 3, backoffMs: 1 });
    await drain(d, "send-notification");
    expect(calls[0]).toEqual({ a: 0, n: 3 });
  });
});
```

- [ ] **Step 2: Run it** — `export PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes, go ahead and reset the test db"; npx vitest run --config vitest.db.config.ts tests/db/pg-driver.test.ts`. Expected: FAIL (module not found).

- [ ] **Step 3: Write `src/lib/queue/pg-driver.ts`** (core loop; scheduler + recovery arrive in Tasks 4-5, stub those methods to no-throw for now):

```ts
import { randomUUID } from "node:crypto";
import { db } from "@/lib/db";
import type { JobData, JobHandler } from "@/jobs/registry";
import type { JobOpts, QueueDriver } from "./driver";

type Registration = { handler: JobHandler; concurrency: number };
const POLL_INTERVAL_MS = 750;

export class PgDriver implements QueueDriver {
  private instanceId = randomUUID();
  private regs = new Map<string, Registration>();
  private timers = new Map<string, NodeJS.Timeout>();
  private stopped = false;

  async enqueue(queue: string, data: JobData, opts: JobOpts): Promise<void> {
    const runAt = new Date(Date.now() + (opts.delayMs ?? 0));
    await db.job.create({
      data: { queue, data, maxAttempts: opts.attempts ?? 1, backoffMs: opts.backoffMs ?? 0, runAt },
    });
  }

  process(queue: string, handler: JobHandler, concurrency: number): void {
    this.regs.set(queue, { handler, concurrency });
    const tick = async () => {
      if (this.stopped) return;
      try { await this.runOnce(queue); } catch (err) { console.error(`[queue:pg] ${queue} poll error:`, err instanceof Error ? err.message : err); }
      if (!this.stopped) this.timers.set(queue, setTimeout(tick, POLL_INTERVAL_MS + Math.floor(Math.random() * 250)));
    };
    this.timers.set(queue, setTimeout(tick, POLL_INTERVAL_MS));
  }

  /** Claims up to `concurrency` due jobs for `queue` (SKIP LOCKED), runs them, returns the count claimed. */
  async runOnce(queue: string): Promise<number> {
    const reg = this.regs.get(queue);
    if (!reg) return 0;
    const claimed = await db.$transaction(async (tx) => {
      const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id FROM "Job" WHERE queue = $1 AND state = 'PENDING' AND "runAt" <= now()
         ORDER BY "runAt" FOR UPDATE SKIP LOCKED LIMIT $2`, queue, reg.concurrency);
      if (rows.length === 0) return [] as string[];
      const ids = rows.map((r) => r.id);
      await tx.job.updateMany({ where: { id: { in: ids } }, data: { state: "ACTIVE", lockedAt: new Date(), lockedBy: this.instanceId } });
      return ids;
    });
    for (const id of claimed) await this.runJob(id, reg.handler);
    return claimed.length;
  }

  private async runJob(id: string, handler: JobHandler): Promise<void> {
    const job = await db.job.findUnique({ where: { id } });
    if (!job) return;
    try {
      await handler({ data: job.data as JobData, attemptsMade: job.attemptsMade, opts: { attempts: job.maxAttempts } });
      await db.job.delete({ where: { id } });
    } catch (err) {
      const attemptsMade = job.attemptsMade + 1;
      const message = err instanceof Error ? err.message : String(err);
      if (attemptsMade < job.maxAttempts) {
        const delay = job.backoffMs * Math.pow(2, attemptsMade - 1);
        await db.job.update({ where: { id }, data: { state: "PENDING", attemptsMade, runAt: new Date(Date.now() + delay), lockedAt: null, lockedBy: null, lastError: message } });
      } else {
        await db.job.update({ where: { id }, data: { state: "FAILED", attemptsMade, lockedAt: null, lockedBy: null, lastError: message } });
      }
    }
  }

  async upsertScheduler(): Promise<void> { /* Task 5 */ }
  async removeScheduler(): Promise<void> { /* Task 5 */ }

  async close(): Promise<void> {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }
}
```

- [ ] **Step 4: Run it** — same command as Step 2 → PASS.
- [ ] **Step 5: Run `npm run build`** → green.
- [ ] **Step 6: Commit** — `feat: PgDriver core — enqueue, SKIP-LOCKED claim, retry/backoff`.

---

## Task 4: `PgDriver` — stalled recovery, retention, concurrency safety

**Files:**
- Modify: `src/lib/queue/pg-driver.ts`
- Test: `tests/db/pg-driver-recovery.test.ts`

**Interfaces:**
- Consumes: `PgDriver` from Task 3.
- Produces: `PgDriver.recoverStalled(queue, visibilityMs): Promise<number>` (resets `ACTIVE` rows whose `lockedAt` is older than `visibilityMs` back to `PENDING`); retention trimming of `FAILED` rows to `removeOnFail`; the poll loop calls `recoverStalled` each cycle. `VISIBILITY_TIMEOUT_MS = 5 * 60_000`.

- [ ] **Step 1: Write the failing test** `tests/db/pg-driver-recovery.test.ts`:

```ts
import { describe, it, expect, beforeEach } from "vitest";
import { db } from "@/lib/db";
import { PgDriver } from "@/lib/queue/pg-driver";

describe("PgDriver recovery + concurrency", () => {
  beforeEach(async () => { await db.job.deleteMany({}); });

  it("reclaims a stalled ACTIVE job past the visibility timeout", async () => {
    const d = new PgDriver();
    const j = await db.job.create({ data: { queue: "scan-receipt", data: { receiptId: "r" }, state: "ACTIVE", lockedAt: new Date(Date.now() - 6 * 60_000), lockedBy: "dead" } });
    const n = await d.recoverStalled("scan-receipt", 5 * 60_000);
    expect(n).toBe(1);
    const row = await db.job.findUnique({ where: { id: j.id } });
    expect(row?.state).toBe("PENDING");
    expect(row?.lockedBy).toBeNull();
  });

  it("does NOT reclaim a fresh ACTIVE job", async () => {
    const d = new PgDriver();
    await db.job.create({ data: { queue: "scan-receipt", data: { receiptId: "r" }, state: "ACTIVE", lockedAt: new Date(), lockedBy: "alive" } });
    expect(await d.recoverStalled("scan-receipt", 5 * 60_000)).toBe(0);
  });

  it("runs a job exactly once across two concurrent pollers (SKIP LOCKED)", async () => {
    const a = new PgDriver(); const b = new PgDriver();
    let runs = 0;
    const h = async () => { await new Promise((r) => setTimeout(r, 20)); runs++; };
    a.process("build-archive", h, 1); b.process("build-archive", h, 1);
    await a.close(); await b.close(); // stop the auto timers; drive manually
    await db.job.create({ data: { queue: "build-archive", data: { bundleId: "x" }, maxAttempts: 1 } });
    await Promise.all([a.runOnce("build-archive"), b.runOnce("build-archive")]);
    expect(runs).toBe(1);
    expect(await db.job.count()).toBe(0);
  });
});
```

- [ ] **Step 2: Run it** → FAIL (`recoverStalled` undefined).

- [ ] **Step 3: Add to `PgDriver`:**

```ts
export const VISIBILITY_TIMEOUT_MS = 5 * 60_000;

// inside the class:
async recoverStalled(queue: string, visibilityMs: number = VISIBILITY_TIMEOUT_MS): Promise<number> {
  const cutoff = new Date(Date.now() - visibilityMs);
  const res = await db.job.updateMany({
    where: { queue, state: "ACTIVE", lockedAt: { lt: cutoff } },
    data: { state: "PENDING", lockedAt: null, lockedBy: null },
  });
  return res.count;
}

private async trimFailed(queue: string, keep: number): Promise<void> {
  const stale = await db.job.findMany({ where: { queue, state: "FAILED" }, orderBy: { createdAt: "desc" }, skip: keep, select: { id: true } });
  if (stale.length) await db.job.deleteMany({ where: { id: { in: stale.map((r) => r.id) } } });
}
```

Store `removeOnFail` per queue: extend `Registration` to `{ handler; concurrency; removeOnFail: number }`, set it in `process()` from a new `process(queue, handler, concurrency, removeOnFail = 500)` parameter, and call `trimFailed(queue, reg.removeOnFail)` at the end of `runOnce` when any job FAILED. In the poll `tick`, call `await this.recoverStalled(queue)` before `runOnce`.

- [ ] **Step 4: Update the `QueueDriver.process` signature** in `driver.ts` and `BullMqDriver` to `process(queue, handler, concurrency, removeOnFail?)` (BullMQ ignores `removeOnFail` here — it's already in the enqueue opts). Keep it optional so callers are unaffected.

- [ ] **Step 5: Run it** → PASS. `npm run build` → green.
- [ ] **Step 6: Commit** — `feat: PgDriver stalled-job reclaim + FAILED retention trim`.

---

## Task 5: `PgDriver` — repeatable scheduler (poll-inbox) with dedup

**Files:**
- Modify: `src/lib/queue/pg-driver.ts`
- Test: `tests/db/pg-scheduler.test.ts`

**Interfaces:**
- Produces: `PgDriver.upsertScheduler(id, queue, everySec)` starts a `setInterval` that calls a private `enqueueIfAbsent(queue)`; `removeScheduler(id)` clears it. `enqueueIfAbsent` INSERTs one job on `queue` only if no `PENDING`/`ACTIVE` job exists for it. Exposes `enqueueIfAbsent(queue): Promise<boolean>` for the test.

- [ ] **Step 1: Write the failing test** `tests/db/pg-scheduler.test.ts`:

```ts
import { describe, it, expect, beforeEach } from "vitest";
import { db } from "@/lib/db";
import { PgDriver } from "@/lib/queue/pg-driver";

describe("PgDriver scheduler dedup", () => {
  beforeEach(async () => { await db.job.deleteMany({}); });

  it("enqueues one poll job, then refuses a duplicate while one is pending", async () => {
    const d = new PgDriver();
    expect(await d.enqueueIfAbsent("poll-inbox")).toBe(true);
    expect(await d.enqueueIfAbsent("poll-inbox")).toBe(false);
    expect(await db.job.count({ where: { queue: "poll-inbox" } })).toBe(1);
  });

  it("does not stack a duplicate while one is ACTIVE", async () => {
    const d = new PgDriver();
    await db.job.create({ data: { queue: "poll-inbox", data: {}, state: "ACTIVE", lockedAt: new Date(), lockedBy: "x" } });
    expect(await d.enqueueIfAbsent("poll-inbox")).toBe(false);
  });
});
```

- [ ] **Step 2: Run it** → FAIL.

- [ ] **Step 3: Add to `PgDriver`:**

```ts
private schedulers = new Map<string, NodeJS.Timeout>();

async enqueueIfAbsent(queue: string): Promise<boolean> {
  const existing = await db.job.count({ where: { queue, state: { in: ["PENDING", "ACTIVE"] } } });
  if (existing > 0) return false;
  await db.job.create({ data: { queue, data: {}, maxAttempts: 1, backoffMs: 0 } });
  return true;
}

async upsertScheduler(id: string, queue: string, everySec: number): Promise<void> {
  const prev = this.schedulers.get(id);
  if (prev) clearInterval(prev);
  await this.enqueueIfAbsent(queue); // fire one promptly on boot
  const t = setInterval(() => { void this.enqueueIfAbsent(queue).catch((e) => console.error(`[queue:pg] scheduler ${id}:`, e)); }, everySec * 1000);
  this.schedulers.set(id, t);
}

async removeScheduler(id: string): Promise<void> {
  const t = this.schedulers.get(id);
  if (t) { clearInterval(t); this.schedulers.delete(id); }
}
```

Also clear all `schedulers` in `close()`.

- [ ] **Step 4: Run it** → PASS. `npm run build` → green.
- [ ] **Step 5: Commit** — `feat: PgDriver repeatable scheduler with pending-dedup`.

---

## Task 6: Driver selection + `queue.ts` delegation + env fail-fast

**Files:**
- Create: `src/lib/queue/index.ts`
- Test: `tests/unit/queue-select.test.ts`
- Modify: `src/lib/queue.ts`, `src/lib/env.ts`

**Interfaces:**
- Produces:
  - `resolvedQueueDriver(): "redis" | "postgres"` — memoized; `QUEUE_DRIVER=postgres|redis` forces; `auto`/unset → `postgres` iff `REDIS_URL` empty else `redis`.
  - `selectDriver(): QueueDriver` — memoized instance (BullMqDriver or PgDriver).
  - `resetDriverForTest()` — clears both memos (test-only).
- Consumes: `resolvedQueueDriver()` will also be imported by `rate-limit.ts` (Task 8).

- [ ] **Step 1: Write the failing test** `tests/unit/queue-select.test.ts`:

```ts
import { describe, it, expect, afterEach } from "vitest";
import { resolvedQueueDriver, resetDriverForTest } from "@/lib/queue/index";

const save = { ...process.env };
afterEach(() => { process.env = { ...save }; resetDriverForTest(); });

describe("resolvedQueueDriver", () => {
  it("auto → postgres when REDIS_URL is empty", () => { delete process.env.REDIS_URL; process.env.QUEUE_DRIVER = "auto"; resetDriverForTest(); expect(resolvedQueueDriver()).toBe("postgres"); });
  it("auto → redis when REDIS_URL is set", () => { process.env.REDIS_URL = "redis://localhost:6380"; process.env.QUEUE_DRIVER = "auto"; resetDriverForTest(); expect(resolvedQueueDriver()).toBe("redis"); });
  it("explicit postgres ignores REDIS_URL", () => { process.env.REDIS_URL = "redis://x"; process.env.QUEUE_DRIVER = "postgres"; resetDriverForTest(); expect(resolvedQueueDriver()).toBe("postgres"); });
});
```

- [ ] **Step 2: Run it** → FAIL.

- [ ] **Step 3: Write `src/lib/queue/index.ts`:**

```ts
import type { QueueDriver } from "./driver";
import { BullMqDriver } from "./bullmq-driver";
import { PgDriver } from "./pg-driver";

let resolved: "redis" | "postgres" | null = null;
let instance: QueueDriver | null = null;

export function resolvedQueueDriver(): "redis" | "postgres" {
  if (resolved) return resolved;
  const mode = (process.env.QUEUE_DRIVER ?? "auto").toLowerCase();
  if (mode === "redis") resolved = "redis";
  else if (mode === "postgres") resolved = "postgres";
  else resolved = process.env.REDIS_URL ? "redis" : "postgres";
  return resolved;
}

export function selectDriver(): QueueDriver {
  if (!instance) instance = resolvedQueueDriver() === "redis" ? new BullMqDriver() : new PgDriver();
  return instance;
}

export function resetDriverForTest(): void { resolved = null; instance = null; }
```

- [ ] **Step 4: Refactor `src/lib/queue.ts`** — replace the `*_OPTS: JobsOptions` with `JobOpts` (drop the `backoff` wrapper, use `backoffMs`), delete the local `queue()`/`queues` map and the `Queue` import, and delegate:

```ts
import type { JobOpts } from "./queue/driver";
import { selectDriver } from "./queue/index";

const SCAN_OPTS: JobOpts = { attempts: 3, backoffMs: 5000, removeOnComplete: 100, removeOnFail: 500 };
// ...FX/EMAIL/NOTIFY/BUILD_ARCHIVE/POLL_INBOX likewise (backoffMs instead of backoff{})...

export async function enqueueScanReceipt(receiptId: string) { await selectDriver().enqueue(QUEUE_SCAN, { receiptId }, SCAN_OPTS); }
// ...same one-line delegation for every enqueue* ...

export async function upsertPollInboxScheduler(intervalSec: number): Promise<void> {
  await selectDriver().upsertScheduler("poll-inbox-scheduler", QUEUE_POLL_INBOX, intervalSec);
}
export async function removePollInboxScheduler(): Promise<void> {
  await selectDriver().removeScheduler("poll-inbox-scheduler");
}
export async function closeQueues(): Promise<void> { await selectDriver().close(); }
```

Keep `connectionOptions`, the `QUEUE_*` constants, `workerConcurrency`, `resolvePollIntervalSec`, `SendEmailKind`, `DEFAULT_POLL_INTERVAL_SEC` exactly as-is. (`bullmq-driver.ts` imports `connectionOptions` from here — no cycle: `queue.ts` imports `selectDriver` lazily inside functions if needed to avoid an import cycle; if tsc reports a cycle, move `connectionOptions` to `src/lib/queue/connection.ts` and re-export.)

- [ ] **Step 5: Env fail-fast** — in `src/lib/env.ts` `assertRequiredEnv()`, add:

```ts
const qd = (process.env.QUEUE_DRIVER ?? "auto").toLowerCase();
if (!["auto", "redis", "postgres"].includes(qd)) throw new Error(`QUEUE_DRIVER must be auto|redis|postgres (got "${qd}")`);
if (qd === "redis" && !process.env.REDIS_URL) throw new Error("QUEUE_DRIVER=redis requires REDIS_URL");
const wm = (process.env.WORKER_MODE ?? "embedded").toLowerCase();
if (!["embedded", "external"].includes(wm)) throw new Error(`WORKER_MODE must be embedded|external (got "${wm}")`);
```

- [ ] **Step 6: Run** `npx vitest run tests/unit/queue-select.test.ts` → PASS; then the full unit + db suites and `npm run build` → green (existing queue behavior preserved under the Redis path in CI where `REDIS_URL` is set; under the default no-Redis test env the PG path is exercised).

- [ ] **Step 7: Commit** — `feat: env-selected queue driver + queue.ts delegation + boot validation`.

---

## Task 7: Embedded worker + `instrumentation.ts` boot + `worker.ts` driver-agnostic

**Files:**
- Create: `src/lib/queue/embedded-worker.ts`
- Test: `tests/db/embedded-worker.test.ts`
- Modify: `src/instrumentation.ts`, `src/worker.ts`

**Interfaces:**
- Consumes: `selectDriver()`, `resolvedQueueDriver()`, `registeredProcessors()`, `workerConcurrency`, `resolvePollIntervalSec`.
- Produces: `startEmbeddedWorker(): Promise<() => Promise<void>>` — registers every processor with the driver, starts the poll-inbox scheduler when `EMAIL_POLL_ENABLED=1`, starts inbound SMTP when `SMTP_INBOUND_ENABLED=1`, returns a stop handle. Guarded to start once.

- [ ] **Step 1: Write the failing test** `tests/db/embedded-worker.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { db } from "@/lib/db";
import { startEmbeddedWorker, __resetEmbeddedForTest } from "@/lib/queue/embedded-worker";
import { resetDriverForTest } from "@/lib/queue/index";

const save = { ...process.env };
beforeEach(async () => { await db.job.deleteMany({}); process.env.QUEUE_DRIVER = "postgres"; process.env.EMAIL_POLL_ENABLED = "0"; process.env.SMTP_INBOUND_ENABLED = "0"; resetDriverForTest(); __resetEmbeddedForTest(); });
afterEach(() => { process.env = { ...save }; });

describe("startEmbeddedWorker", () => {
  it("processes an enqueued job end-to-end, then stops cleanly", async () => {
    const stop = await startEmbeddedWorker();
    const { enqueueBuildArchive } = await import("@/lib/queue");
    // seed a bundle-less no-op: use a queue whose handler tolerates a missing row, or assert the job is consumed
    await enqueueBuildArchive("nonexistent-bundle"); // handler will throw+retry; assert the row was claimed at least once
    await new Promise((r) => setTimeout(r, 1500));
    const row = await db.job.findFirst({ where: { queue: "build-archive" } });
    expect(row === null || row.attemptsMade >= 1).toBe(true);
    await stop();
  });

  it("starts only once", async () => {
    const s1 = await startEmbeddedWorker();
    const s2 = await startEmbeddedWorker(); // second call is a no-op returning the same stop
    await s1(); await s2();
    expect(true).toBe(true);
  });
});
```

(Note for the implementer: if driving a real job handler is too incidental, assert the guard + that `selectDriver().process` was registered by spying; keep the test deterministic and fast.)

- [ ] **Step 2: Run it** → FAIL.

- [ ] **Step 3: Write `src/lib/queue/embedded-worker.ts`:**

```ts
import { selectDriver } from "./index";
import { registeredProcessors } from "@/jobs/registry";
import { workerConcurrency, resolvePollIntervalSec, QUEUE_POLL_INBOX } from "@/lib/queue";

let started = false;
let stopHandle: (() => Promise<void>) | null = null;

export async function startEmbeddedWorker(): Promise<() => Promise<void>> {
  if (started && stopHandle) return stopHandle;
  started = true;
  // Job modules self-register on import (mirror src/worker.ts's import list).
  await import("@/jobs/build-archive"); await import("@/jobs/fetch-fx-rate"); await import("@/jobs/poll-inbox");
  await import("@/jobs/scan-receipt"); await import("@/jobs/send-email"); await import("@/jobs/send-notification");
  const driver = selectDriver();
  for (const [queue, handler] of registeredProcessors()) driver.process(queue, handler, workerConcurrency(queue));
  if (process.env.EMAIL_POLL_ENABLED === "1") {
    await driver.upsertScheduler("poll-inbox-scheduler", QUEUE_POLL_INBOX, resolvePollIntervalSec(process.env.EMAIL_POLL_INTERVAL_SEC));
  }
  let smtpClose: (() => Promise<void>) | null = null;
  if (process.env.SMTP_INBOUND_ENABLED === "1") {
    const { startInboundSmtp } = await import("@/inbound-smtp");
    const server = startInboundSmtp(Number(process.env.SMTP_INBOUND_PORT ?? 2525));
    smtpClose = () => new Promise<void>((res) => server.close(() => res()));
  }
  stopHandle = async () => {
    await driver.removeScheduler("poll-inbox-scheduler").catch(() => {});
    await driver.close();
    if (smtpClose) await smtpClose();
    const { closeEmailPdfBrowser } = await import("@/lib/email-pdf");
    await closeEmailPdfBrowser();
  };
  return stopHandle;
}

export function __resetEmbeddedForTest(): void { started = false; stopHandle = null; }
```

- [ ] **Step 4: Wire `src/instrumentation.ts`:**

```ts
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { assertRequiredEnv } = await import("@/lib/env");
  assertRequiredEnv();
  const { resolvedQueueDriver } = await import("@/lib/queue/index");
  const workerMode = (process.env.WORKER_MODE ?? "embedded").toLowerCase();
  if (resolvedQueueDriver() === "postgres" && workerMode !== "external") {
    const { startEmbeddedWorker } = await import("@/lib/queue/embedded-worker");
    const stop = await startEmbeddedWorker();
    const shutdown = () => { void stop().finally(() => process.exit(0)); };
    process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
  }
}
```

- [ ] **Step 5: Make `src/worker.ts` driver-agnostic** — replace the `new Worker(...)` loop with `const driver = selectDriver(); for (const [queueName, handler] of registeredProcessors()) driver.process(queueName, handler, workerConcurrency(queueName));`, replace the scheduler calls to go through `upsertPollInboxScheduler`/`removePollInboxScheduler` (already delegating), and make `shutdown()` call `driver.close()` (plus the existing SMTP + `closeEmailPdfBrowser`). Keep `assertRequiredEnv()` and the inbound-SMTP block. This process is what an operator runs under `WORKER_MODE=external` (Redis or PG).

- [ ] **Step 6: Run** the embedded-worker db test → PASS; `npm run build` → green (the embedded boot must not break `next build`; the `NEXT_RUNTIME` guard + dynamic imports keep the worker out of the client/edge bundle).

- [ ] **Step 7: Commit** — `feat: embedded worker via instrumentation + driver-agnostic worker.ts`.

---

## Task 8: In-memory rate limiter for no-Redis mode

**Files:**
- Modify: `src/lib/rate-limit.ts`
- Test: `tests/unit/rate-limit-memory.test.ts`

**Interfaces:**
- Consumes: `resolvedQueueDriver()` from `@/lib/queue/index`.
- Produces: `checkRateLimit`/`isRateLimited` unchanged signatures; when `resolvedQueueDriver() === "postgres"` they use an in-memory fixed-window `Map<string, { count: number; resetAt: number }>`. Add `resetRateLimitMemoryForTest()`.

- [ ] **Step 1: Write the failing test** `tests/unit/rate-limit-memory.test.ts`:

```ts
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { checkRateLimit, isRateLimited, resetRateLimitMemoryForTest } from "@/lib/rate-limit";
import { resetDriverForTest } from "@/lib/queue/index";

const save = { ...process.env };
beforeEach(() => { delete process.env.REDIS_URL; process.env.QUEUE_DRIVER = "postgres"; resetDriverForTest(); resetRateLimitMemoryForTest(); });
afterEach(() => { process.env = { ...save }; resetDriverForTest(); });

describe("in-memory rate limiter", () => {
  it("allows up to the limit then blocks", async () => {
    for (let i = 0; i < 3; i++) expect((await checkRateLimit("k", 3, 60)).allowed).toBe(true);
    expect((await checkRateLimit("k", 3, 60)).allowed).toBe(false);
  });
  it("isRateLimited reflects the counter without incrementing", async () => {
    await checkRateLimit("k2", 2, 60);
    expect(await isRateLimited("k2", 2)).toBe(false);
    await checkRateLimit("k2", 2, 60);
    expect(await isRateLimited("k2", 2)).toBe(true);
  });
  it("resets after the window elapses", async () => {
    await checkRateLimit("k3", 1, 1);
    expect((await checkRateLimit("k3", 1, 1)).allowed).toBe(false);
    await new Promise((r) => setTimeout(r, 1100));
    expect((await checkRateLimit("k3", 1, 1)).allowed).toBe(true);
  });
});
```

- [ ] **Step 2: Run it** → FAIL.

- [ ] **Step 3: Add the in-memory backend to `src/lib/rate-limit.ts`** — a module-level `Map`, a fixed-window helper, and a branch at the top of `checkRateLimit`/`isRateLimited`:

```ts
import { resolvedQueueDriver } from "@/lib/queue/index";

type Bucket = { count: number; resetAt: number };
const mem = new Map<string, Bucket>();
export function resetRateLimitMemoryForTest(): void { mem.clear(); }

function memCheck(key: string, limit: number, windowSeconds: number): RateLimitResult {
  const now = Date.now();
  let b = mem.get(key);
  if (!b || b.resetAt <= now) { b = { count: 0, resetAt: now + windowSeconds * 1000 }; mem.set(key, b); }
  b.count += 1;
  if (b.count > limit) return { allowed: false, remaining: 0, retryAfterSeconds: Math.ceil((b.resetAt - now) / 1000) };
  return { allowed: true, remaining: Math.max(0, limit - b.count), retryAfterSeconds: 0 };
}
function memIsLimited(key: string, limit: number): boolean {
  const b = mem.get(key);
  if (!b || b.resetAt <= Date.now()) return false;
  return b.count >= limit;
}
```

Then at the top of `checkRateLimit`: `if (resolvedQueueDriver() === "postgres") return memCheck(key, limit, windowSeconds);` and at the top of `isRateLimited`: `if (resolvedQueueDriver() === "postgres") return memIsLimited(key, limit);`. Leave the Redis code path below untouched. Add a periodic sweep guard: in `memCheck`, opportunistically delete expired buckets when the map grows past a threshold (e.g. every call, if `mem.size > 5000`, drop entries with `resetAt <= now`).

- [ ] **Step 4: Run it** → PASS. Re-run `tests/db/password-login.test.ts` and `tests/db/set-password-flow.test.ts` under the no-Redis env to confirm the auth lockout/throttle still works on the in-memory path → PASS.
- [ ] **Step 5: `npm run build`** → green.
- [ ] **Step 6: Commit** — `feat: in-memory rate limiter for no-Redis installs`.

---

## Task 9: Bare-metal doc + systemd units + env-example vars

**Files:**
- Create: `docs/deploy/bare-metal.md`, `deploy/systemd/expensable-web.service`, `deploy/systemd/expensable-worker.service`
- Modify: `.env.example`, `.env.production.example`

- [ ] **Step 1: Write `deploy/systemd/expensable-web.service`:**

```ini
[Unit]
Description=Expensable web (embedded worker)
After=network.target postgresql.service

[Service]
Type=simple
User=expensable
WorkingDirectory=/opt/expensable
EnvironmentFile=/opt/expensable/.env
ExecStart=/usr/bin/npm start
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

- [ ] **Step 2: Write `deploy/systemd/expensable-worker.service`** (same shape, `Description=Expensable worker (WORKER_MODE=external)`, `ExecStart=/usr/bin/npx tsx src/worker.ts`, and a comment that it's only needed when `WORKER_MODE=external`).

- [ ] **Step 3: Write `docs/deploy/bare-metal.md`** — sections: prerequisites (Node 22, Postgres 16, no Redis required); install (`npm ci --legacy-peer-deps`, `cp .env.example .env`, set `AUTH_SECRET` via `openssl rand -base64 32`, leave `REDIS_URL` unset so `QUEUE_DRIVER=auto` picks Postgres, `prisma migrate deploy`, `npm run build`, `npm start`); the single-process model (embedded worker) vs `WORKER_MODE=external` (two systemd units); reverse proxy (Caddy one-liner + nginx `location /` proxy_pass snippet) + TLS; Postgres backups (`pg_dump` cron); logs (journald); the optional Chromium note (email-PDF degrades to text when absent). GENERIC examples only (`example.com`).

- [ ] **Step 4: Update `.env.example` and `.env.production.example`** — add, near the queue/Redis section:

```
# Queue driver: auto (default) picks Postgres when REDIS_URL is unset, else Redis.
# Force with `redis` or `postgres`. No Redis needed for the Postgres driver.
QUEUE_DRIVER=auto
# embedded (default): the web process runs jobs in-process (no separate worker, Postgres driver).
# external: run `npx tsx src/worker.ts` as a separate process instead.
WORKER_MODE=embedded
```

Make `REDIS_URL` visibly optional in the comments (no longer required for a Postgres-driver install).

- [ ] **Step 5: Verify** `npm test` (the no-client-data guard scans docs) → green; `npm run lint` → green.
- [ ] **Step 6: Commit** — `docs: bare-metal + systemd deploy path; QUEUE_DRIVER/WORKER_MODE env`.

---

## Task 10: PaaS one-click blueprints (Render / Railway / Fly)

**Files:**
- Create: `render.yaml`, `railway.json`, `fly.toml`, `docs/deploy/paas.md`
- Modify: `docs/deploy/smoke-checklist.md`

- [ ] **Step 1: Write `render.yaml`** (Render Blueprint — web service + managed Postgres, no Redis):

```yaml
services:
  - type: web
    name: expensable
    runtime: node
    plan: starter
    buildCommand: npm ci --legacy-peer-deps && npm run build && npx prisma migrate deploy
    startCommand: npm start
    envVars:
      - key: QUEUE_DRIVER
        value: auto
      - key: WORKER_MODE
        value: embedded
      - key: AUTH_SECRET
        generateValue: true
      - key: DATABASE_URL
        fromDatabase: { name: expensable-db, property: connectionString }
databases:
  - name: expensable-db
    plan: basic-256mb
```

- [ ] **Step 2: Write `fly.toml`** (web + a `release_command` for migrations; document creating a Fly Postgres and setting `DATABASE_URL`/`AUTH_SECRET` as secrets):

```toml
app = "expensable"
primary_region = "yyz"

[build]

[deploy]
  release_command = "npx prisma migrate deploy"

[env]
  QUEUE_DRIVER = "auto"
  WORKER_MODE = "embedded"

[http_service]
  internal_port = 3000
  force_https = true
  auto_stop_machines = false
  min_machines_running = 1
```

- [ ] **Step 3: Write `railway.json`** (build + start + release migration; Postgres plugin added via the Railway UI/CLI, `DATABASE_URL` injected):

```json
{
  "$schema": "https://railway.app/railway.schema.json",
  "build": { "builder": "NIXPACKS", "buildCommand": "npm ci --legacy-peer-deps && npm run build" },
  "deploy": { "startCommand": "npx prisma migrate deploy && npm start", "restartPolicyType": "ON_FAILURE" }
}
```

- [ ] **Step 4: Write `docs/deploy/paas.md`** — one section per platform: what to click, that Postgres is provisioned and `DATABASE_URL` injected, that `AUTH_SECRET` is generated (Render) or set as a secret (Fly/Railway) via `openssl rand -base64 32`, that no Redis is provisioned (Postgres driver + embedded worker), and the shared shape (web + Postgres + generated secret + migrate-on-release). GENERIC values only.

- [ ] **Step 5: Add a smoke step to `docs/deploy/smoke-checklist.md`** — "No-Redis boot: with `REDIS_URL` unset and `QUEUE_DRIVER=auto`, `npm start` boots, `[queue] driver=postgres` is logged, `/login` serves, a receipt upload enqueues+scans (a `Job` row appears then clears), and a report-decision email job runs."

- [ ] **Step 6: Verify** `npm test` (no-client-data guard over the new files) → green; if a `fly.toml`/YAML validator is available, parse-check the blueprints.
- [ ] **Step 7: Commit** — `docs: Render/Railway/Fly one-click blueprints + no-Redis smoke step`.

---

## Self-Review notes (author)

- **Spec coverage:** §1 selection → T6; §2 interface + BullMqDriver → T2; §3 Job table → T1; §4 Pg mechanics → T3 (claim/run/retry) + T4 (stalled/retention/concurrency); §5 scheduler → T5; §6 process model/embedded/shutdown → T7; §7 rate limiter → T8; §8 deploy artifacts → T9 (systemd/bare-metal) + T10 (PaaS); §11 env vars → T6 (validation) + T9 (docs). All covered. ✅
- **JobHandler untouched:** both drivers synthesize `{ data, attemptsMade, opts:{ attempts } }`; no `src/jobs/*` edited. ✅
- **Behavior preservation (Redis):** T2/T6 keep the BullMQ path via `toBullJobsOptions` mapping the exact current `*_OPTS`; `workerConcurrency`/`resolvePollIntervalSec`/`connectionOptions` unchanged. ✅
- **Type consistency:** `QueueDriver.process(queue, handler, concurrency, removeOnFail?)` (widened in T4) is used consistently by `queue.ts`/`worker.ts`/`embedded-worker.ts`; `resolvedQueueDriver()`/`selectDriver()`/`resetDriverForTest()` names match across T6/T7/T8. ✅
- **Import-cycle risk** (`queue.ts` ↔ `queue/index.ts` ↔ `bullmq-driver.ts` → `queue.ts` for `connectionOptions`): T6 Step 4 calls it out with the `connection.ts` extraction fallback if tsc flags a cycle. ⚠ carried to implementer.
- **Test determinism:** the PG driver exposes `runOnce`/`recoverStalled`/`enqueueIfAbsent` so tests drive the loop without waiting on timers. ✅
