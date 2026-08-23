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
