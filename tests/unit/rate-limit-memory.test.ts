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
