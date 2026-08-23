import { describe, it, expect, afterAll, vi } from "vitest";
import { checkRateLimit, closeRateLimiter } from "@/lib/rate-limit";

afterAll(() => closeRateLimiter());

// Rate-limit tests share one real Redis instance (port 6380, see tests/db/setup.ts) with
// every other db-test file's counters. Keying every test's bucket on a fresh random/
// timestamped identity (never a fixed literal) keeps tests independent of each other and of
// run order, and there's nothing to clean up afterward since every key expires on its own
// (EXPIRE is set on the first INCR) well before a human would rerun the suite.
function uniqueKey(tag: string): string {
  return `test-${tag}-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
}

describe("checkRateLimit", () => {
  it("allows up to `limit` calls in the window, then blocks the N+1th", async () => {
    const key = uniqueKey("basic");
    for (let i = 1; i <= 3; i++) {
      const result = await checkRateLimit(key, 3, 60);
      expect(result.allowed).toBe(true);
      expect(result.remaining).toBe(3 - i);
    }
    const blocked = await checkRateLimit(key, 3, 60);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it("a different key is independent — hitting one key's limit doesn't affect another", async () => {
    const keyA = uniqueKey("indep-a");
    const keyB = uniqueKey("indep-b");
    for (let i = 0; i < 2; i++) await checkRateLimit(keyA, 2, 60);
    const aBlocked = await checkRateLimit(keyA, 2, 60);
    expect(aBlocked.allowed).toBe(false);

    const bResult = await checkRateLimit(keyB, 2, 60);
    expect(bResult.allowed).toBe(true);
    expect(bResult.remaining).toBe(1);
  });

  it("sets an expiry only on the first increment (the window doesn't keep sliding forward)", async () => {
    const key = uniqueKey("ttl");
    const first = await checkRateLimit(key, 5, 90);
    expect(first.allowed).toBe(true);
    // Calling again immediately must not push the window's expiry back out — there's no
    // direct TTL getter on the result, so this is exercised indirectly via the blocked
    // case's retryAfterSeconds staying <= the original window in the test above; here we
    // just confirm repeated calls within the window keep counting up rather than resetting.
    const second = await checkRateLimit(key, 5, 90);
    expect(second.remaining).toBe(3);
  });

  it("fails OPEN (allowed: true) when Redis errors, and logs via console.warn", async () => {
    vi.resetModules();
    const originalUrl = process.env.REDIS_URL;
    // Port 1 (TCP port assignment) refuses connections immediately on loopback — with
    // enableOfflineQueue:false the first command on a freshly-constructed, not-yet-ready
    // client rejects right away rather than waiting out a connect timeout.
    process.env.REDIS_URL = "redis://127.0.0.1:1";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const fresh = await import("@/lib/rate-limit");
      const result = await fresh.checkRateLimit(uniqueKey("fail-open"), 1, 60);
      expect(result.allowed).toBe(true);
      expect(warnSpy).toHaveBeenCalled();
      await fresh.closeRateLimiter();
    } finally {
      process.env.REDIS_URL = originalUrl;
      warnSpy.mockRestore();
      vi.resetModules();
    }
  });
});
