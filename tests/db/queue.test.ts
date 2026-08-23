import { describe, it, expect, afterAll } from "vitest";
import { Worker } from "bullmq";
import { connectionOptions, QUEUE_SCAN, enqueueScanReceipt, closeQueues } from "@/lib/queue";

describe("queue plumbing", () => {
  afterAll(async () => {
    await closeQueues();
  });

  it("enqueues a scan job that a worker can consume", async () => {
    const received: string[] = [];
    const worker = new Worker(
      QUEUE_SCAN,
      async (job) => { received.push(job.data.receiptId); },
      { connection: connectionOptions() }
    );
    await worker.waitUntilReady();
    await enqueueScanReceipt("r-test-1");
    await new Promise((r) => setTimeout(r, 1500));
    expect(received).toContain("r-test-1");
    await worker.close();
  }, 15000);
});
