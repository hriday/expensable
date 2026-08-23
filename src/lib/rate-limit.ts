import Redis, { RedisOptions } from "ioredis";
import { connectionOptions } from "@/lib/queue";
import { resolvedQueueDriver } from "@/lib/queue/index";

// Plan 23 batch 4 (H9/M1/M2): a single Redis-backed fixed-window counter shared by every
// rate-limited path in the app (paid-scan uploads, phone/email verification sends). Reuses
// the app's existing ioredis connection shape from src/lib/queue.ts's connectionOptions() —
// no second Redis client stack, no new dependency (ioredis is already a direct dependency
// via BullMQ).
//
// `maxRetriesPerRequest: 1` is the load-bearing option for the fail-open ruling below: a
// command issued while the connection isn't `ready` yet (still finishing its initial TCP
// handshake, or reconnecting after a drop) is queued as normal — so the handful of
// milliseconds a *healthy* connection takes to come up right after this client is
// constructed doesn't itself cause a false failure — but is only allowed a single retry
// against a connection that keeps failing before its promise rejects, rather than the
// default 20 (which could stall a receipt upload for many seconds against a genuinely dead
// Redis). The default retryStrategy is kept (not overridden), so the client keeps
// reconnecting in the background afterward and a transient outage self-heals without an
// app restart.
let client: Redis | null = null;

function getClient(): Redis {
  if (!client) {
    client = new Redis({
      ...(connectionOptions() as RedisOptions),
      maxRetriesPerRequest: 1,
    });
    // ioredis throws if an 'error' event has no listener; the actual fail-open handling
    // (and its console.warn) lives in checkRateLimit's catch below, so this just prevents
    // an unhandled-error crash during connection hiccups.
    client.on("error", (err) => {
      console.warn("[rate-limit] redis client error:", err instanceof Error ? err.message : err);
    });
  }
  return client;
}

export type RateLimitResult = { allowed: boolean; remaining: number; retryAfterSeconds: number };

// Plan (deploy flexibility) Task 8: an in-process fixed-window limiter used when the app runs
// on the Postgres queue driver (no Redis configured). Without this, a no-Redis install would
// have NO login lockout / reset throttle, since checkRateLimit/isRateLimited would silently
// depend on a Redis connection that doesn't exist. Same shape/semantics as the Redis path
// below, just backed by a module-level Map instead of a shared cache — acceptable because a
// single Node process is the only thing enforcing these limits when Redis isn't in play.
type Bucket = { count: number; resetAt: number };
const mem = new Map<string, Bucket>();

/** Clears the in-memory rate-limit store. Test-only. */
export function resetRateLimitMemoryForTest(): void {
  mem.clear();
}

function memCheck(key: string, limit: number, windowSeconds: number): RateLimitResult {
  const now = Date.now();
  // Opportunistic sweep so a long-running no-Redis process doesn't accumulate unbounded
  // expired buckets (e.g. one per distinct IP/email that rate-limited paths key on).
  if (mem.size > 5000) {
    for (const [k, v] of mem) {
      if (v.resetAt <= now) mem.delete(k);
    }
  }
  let b = mem.get(key);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + windowSeconds * 1000 };
    mem.set(key, b);
  }
  b.count += 1;
  if (b.count > limit) {
    return { allowed: false, remaining: 0, retryAfterSeconds: Math.ceil((b.resetAt - now) / 1000) };
  }
  return { allowed: true, remaining: Math.max(0, limit - b.count), retryAfterSeconds: 0 };
}

function memIsLimited(key: string, limit: number): boolean {
  const b = mem.get(key);
  if (!b || b.resetAt <= Date.now()) return false;
  return b.count >= limit;
}

/**
 * Redis-backed fixed-window rate limiter: `INCR` the window's counter (namespaced
 * `rl:<key>`), setting `EXPIRE windowSeconds` only on the increment that creates the key
 * (count === 1) so the window doesn't keep sliding forward on every call.
 *
 * Fails OPEN on any Redis error — availability over strictness, per Plan 23's global
 * ruling ("a Redis outage must not lock everyone out of uploading receipts") — and logs via
 * console.warn so an outage is visible without taking the app down.
 */
export async function checkRateLimit(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
  if (resolvedQueueDriver() === "postgres") return memCheck(key, limit, windowSeconds);
  const redisKey = `rl:${key}`;
  try {
    const redis = getClient();
    const count = await redis.incr(redisKey);
    if (count === 1) {
      await redis.expire(redisKey, windowSeconds);
    }
    if (count > limit) {
      const ttl = await redis.ttl(redisKey);
      return { allowed: false, remaining: 0, retryAfterSeconds: ttl > 0 ? ttl : windowSeconds };
    }
    return { allowed: true, remaining: Math.max(0, limit - count), retryAfterSeconds: 0 };
  } catch (err) {
    console.warn(`[rate-limit] Redis error checking "${redisKey}" — failing open:`, err instanceof Error ? err.message : err);
    return { allowed: true, remaining: limit, retryAfterSeconds: 0 };
  }
}

/**
 * Read-only companion to checkRateLimit: reports whether `key`'s window is ALREADY at/over
 * `limit`, without incrementing it. For callers that only want to increment on certain
 * outcomes (e.g. password-login lockout, Task 7 fix: only failed attempts should count
 * toward the lockout, but a locked-out account must still block a correct password) —
 * `checkRateLimit` alone can't express that, since every call increments.
 *
 * Fails OPEN (returns `false`, i.e. "not limited") on any Redis error, matching
 * checkRateLimit's own fail-open ruling — a Redis outage must never lock everyone out.
 */
export async function isRateLimited(key: string, limit: number): Promise<boolean> {
  if (resolvedQueueDriver() === "postgres") return memIsLimited(key, limit);
  const redisKey = `rl:${key}`;
  try {
    const redis = getClient();
    const raw = await redis.get(redisKey);
    const count = raw ? Number(raw) : 0;
    return count >= limit;
  } catch (err) {
    console.warn(`[rate-limit] Redis error checking "${redisKey}" — failing open:`, err instanceof Error ? err.message : err);
    return false;
  }
}

/** Closes the shared client, if one was ever created. For graceful shutdown / test teardown. */
export async function closeRateLimiter(): Promise<void> {
  if (client) {
    client.disconnect();
    client = null;
  }
}
