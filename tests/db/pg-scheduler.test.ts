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
