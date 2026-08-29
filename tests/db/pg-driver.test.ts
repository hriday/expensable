import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { db } from "@/lib/db";
import { PgDriver } from "@/lib/queue/pg-driver";

async function drain(driver: PgDriver, queue: string, rounds = 10) {
  for (let i = 0; i < rounds; i++) { if ((await driver.runOnce(queue)) === 0) break; }
}

// process() starts a 750ms self-rescheduling background poll loop (stopped only by close()).
// These tests drive processing deterministically via drain()/runOnce, so a surviving poller is
// pure hazard: a poller leaked by an earlier test (or a sibling pg-driver-* file, since the db
// suite shares one worker process) keeps ticking and can claim a later test's job out from under
// its drain — the source of the full-suite-only flakes. Track every driver and close it after
// each test so no poller outlives the test that created it. (runOnce reads this.regs and doesn't
// consult `stopped`, so close() never breaks the manual drain within a test.)
const drivers: PgDriver[] = [];
function makeDriver(): PgDriver {
  const d = new PgDriver();
  drivers.push(d);
  return d;
}

describe("PgDriver", () => {
  beforeEach(async () => { await db.job.deleteMany({}); });
  afterEach(async () => {
    for (const d of drivers) await d.close();
    drivers.length = 0;
  });

  it("enqueues, claims, runs, and deletes on success", async () => {
    const seen: string[] = [];
    const d = makeDriver();
    d.process("scan-receipt", async (job) => { if ("receiptId" in job.data) seen.push(job.data.receiptId); }, 2);
    await d.enqueue("scan-receipt", { receiptId: "r1" }, { attempts: 3, backoffMs: 5000 });
    await drain(d, "scan-receipt");
    expect(seen).toEqual(["r1"]);
    expect(await db.job.count({ where: { queue: "scan-receipt" } })).toBe(0);
  });

  it("retries with exponential backoff then marks FAILED at exhaustion", async () => {
    const d = makeDriver();
    d.process("send-email", async () => { throw new Error("boom"); }, 1);
    await d.enqueue("send-email", { kind: "report-submitted", reportId: "x" }, { attempts: 2, backoffMs: 3_600_000 });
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
    const d = makeDriver();
    const calls: Array<{ a: number; n?: number }> = [];
    d.process("send-notification", async (job) => { calls.push({ a: job.attemptsMade, n: job.opts?.attempts }); throw new Error("x"); }, 1);
    await d.enqueue("send-notification", { receiptId: "r" }, { attempts: 3, backoffMs: 1 });
    await drain(d, "send-notification");
    expect(calls[0]).toEqual({ a: 0, n: 3 });
  });
});
