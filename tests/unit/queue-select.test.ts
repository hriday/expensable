import { describe, it, expect, afterEach } from "vitest";
import { resolvedQueueDriver, resetDriverForTest } from "@/lib/queue/index";

const save = { ...process.env };
afterEach(() => { process.env = { ...save }; resetDriverForTest(); });

describe("resolvedQueueDriver", () => {
  it("auto → postgres when REDIS_URL is empty", () => { delete process.env.REDIS_URL; process.env.QUEUE_DRIVER = "auto"; resetDriverForTest(); expect(resolvedQueueDriver()).toBe("postgres"); });
  it("auto → redis when REDIS_URL is set", () => { process.env.REDIS_URL = "redis://localhost:6380"; process.env.QUEUE_DRIVER = "auto"; resetDriverForTest(); expect(resolvedQueueDriver()).toBe("redis"); });
  it("explicit postgres ignores REDIS_URL", () => { process.env.REDIS_URL = "redis://x"; process.env.QUEUE_DRIVER = "postgres"; resetDriverForTest(); expect(resolvedQueueDriver()).toBe("postgres"); });
});
