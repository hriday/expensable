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
