import { execSync } from "node:child_process";
import { Queue } from "bullmq";
import IORedis from "ioredis";
import { PrismaClient } from "@prisma/client";
import { DIMENSION_ENTITIES, DIMENSION_DEPARTMENTS } from "../../prisma/dimensions-seed-data";

const QUEUE_NAMES = ["scan-receipt", "fetch-fx-rate", "send-email", "send-notification", "build-archive", "poll-inbox"];

// Mirrors src/lib/queue.ts's connectionOptions() - duplicated (rather than imported) so
// this setup script has no dependency on the app's module graph / path aliases, and can
// run standalone before anything else in the test process has been set up.
function connectionOptions(): Record<string, string | number | boolean | object> {
  const url = new URL(process.env.REDIS_URL ?? "redis://localhost:6380");
  const opts: Record<string, string | number | boolean | object> = { host: url.hostname, port: Number(url.port || 6379) };
  if (url.username) opts.username = url.username;
  if (url.password) opts.password = url.password;
  if (url.protocol === "rediss:") opts.tls = {};
  return opts;
}

// Every test file that enqueues jobs shares the same Redis instance/queues, so leftover
// jobs from one test file's queues can bleed into another's `drainOne*Job` helpers and
// make test outcomes depend on run order. Obliterate every queue this app uses once,
// globally, before any test file runs - this must stay resilient to Redis being down
// (obliterate() itself is best-effort per-queue) so a missing Redis doesn't take down the
// whole DB test suite for tests that don't touch queues at all.
async function obliterateQueues(): Promise<void> {
  for (const name of QUEUE_NAMES) {
    const q = new Queue(name, { connection: connectionOptions() });
    try {
      await q.obliterate({ force: true });
    } catch (err) {
      console.warn(`[tests/db/setup] failed to obliterate queue "${name}" (is Redis running?):`, err instanceof Error ? err.message : err);
    } finally {
      await q.close().catch(() => {});
    }
  }
}

// `prisma db push` (below) resets the schema from prisma/schema.prisma but runs no data
// migration or seed script - unlike a real deploy (prisma/seed.ts's seedBaseData()
// idempotently upserts DIMENSION_ENTITIES/DIMENSION_DEPARTMENTS right after `migrate
// deploy`), a freshly-pushed test database has zero Entity/Department rows.
// Receipt.entityId is NOT NULL, so every db test file that creates a receipt needs a
// default entity to exist before it runs - insert the same rows here (by code, same lists
// prisma/seed.ts upserts - currently just the one generic DEFAULT entity and zero
// departments, see prisma/dimensions-seed-data.ts) so src/lib/dimensions.ts's
// defaultEntityId() resolves for every test file's receipt fixtures, same as prod/dev.
//
// `db push` also only ever applies what schema.prisma can express - it diffs the live
// schema against the Prisma data model directly and does NOT replay migration.sql files.
// The sage_dimensions migration's partial unique index on Entity(isDefault) WHERE
// isDefault (Prisma's schema.prisma has no way to declare partial indexes, so it only
// exists as hand-written raw SQL in that migration) is therefore silently absent from a
// db-push-built test database unless created here too. Without it, updateEntity's
// concurrent-default-flip guard (src/lib/dimensions.ts) has no enforcement at all under
// `test:db` - confirmed by hand: a genuinely-overlapping concurrent flip test only started
// failing the way production would once this index was added here.
async function seedDimensions(url: string): Promise<void> {
  const db = new PrismaClient({ datasources: { db: { url } } });
  try {
    await db.$executeRawUnsafe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "Entity_isDefault_key" ON "Entity"("isDefault") WHERE "isDefault" = true`
    );
    for (const e of DIMENSION_ENTITIES) {
      await db.entity.upsert({
        where: { code: e.code },
        create: { name: e.name, code: e.code, isDefault: e.isDefault },
        update: { name: e.name },
      });
    }
    for (const d of DIMENSION_DEPARTMENTS) {
      await db.department.upsert({
        where: { code: d.code },
        create: { code: d.code, name: d.name },
        update: { name: d.name },
      });
    }
  } finally {
    await db.$disconnect();
  }
}

// Rate-limit counters (src/lib/rate-limit.ts) live in Redis under the `rl:` prefix with a
// TTL equal to their window (e.g. login lockout 15 min, set/forgot-password throttles). They
// are set via raw INCR/EXPIRE, NOT through a BullMQ queue, so obliterateQueues() above does
// not touch them. Without clearing them, running the db suite twice inside a rate-limit
// window lets a prior run's counters push the second run past a limit → routes correctly
// return 429 and assertions expecting 200/400 flake. Delete every `rl:*` key once, globally,
// before any test file runs. Best-effort/resilient to Redis being down (same contract as
// obliterateQueues) so a missing Redis doesn't fail tests that never touch rate limits.
async function flushRateLimitKeys(): Promise<void> {
  const redis = new IORedis({ ...connectionOptions(), maxRetriesPerRequest: null, lazyConnect: true });
  try {
    await redis.connect();
    let cursor = "0";
    do {
      const [next, keys] = await redis.scan(cursor, "MATCH", "rl:*", "COUNT", 500);
      cursor = next;
      if (keys.length) await redis.del(...keys);
    } while (cursor !== "0");
  } catch (err) {
    console.warn(`[tests/db/setup] failed to flush rate-limit keys (is Redis running?):`, err instanceof Error ? err.message : err);
  } finally {
    await redis.quit().catch(() => {});
  }
}

export default async function setup() {
  // The db suite exercises the app on the Redis/BullMQ queue driver (its long-standing
  // assumption — several tests spin up a real BullMQ Worker). Pin REDIS_URL so
  // resolvedQueueDriver() selects "redis" (auto → redis when REDIS_URL is set). The Postgres
  // driver has its own dedicated tests (pg-driver*/recovery/scheduler/embedded-worker).
  process.env.REDIS_URL ??= "redis://localhost:6380";

  // M9 (CSRF / origin check, Plan 23 batch 7): assertSameOrigin (src/lib/api-route.ts) derives
  // the app's own origin from APP_URL (falling back to AUTH_URL) and rejects any mutating
  // request whose Origin header doesn't match. Fix it deterministically here so every db test
  // file's mutating-request builders can send a matching `Origin: "http://localhost:3000"`
  // header, same as a real same-origin browser would send.
  process.env.APP_URL = "http://localhost:3000";

  const url = process.env.TEST_DATABASE_URL ?? "postgresql://expense:expense@localhost:5433/expense_test";
  execSync("npx prisma db push --force-reset --skip-generate", {
    env: { ...process.env, DATABASE_URL: url },
    stdio: "inherit",
  });
  process.env.DATABASE_URL = url;

  await seedDimensions(url);
  await obliterateQueues();
  await flushRateLimitKeys();
}
