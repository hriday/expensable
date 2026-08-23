import { describe, it, expect } from "vitest";
import { db } from "@/lib/db";

describe("Job model", () => {
  it("persists a job row with defaults", async () => {
    const j = await db.job.create({ data: { queue: "scan-receipt", data: { receiptId: "r1" }, maxAttempts: 3, backoffMs: 5000 } });
    expect(j.state).toBe("PENDING");
    expect(j.attemptsMade).toBe(0);
    expect(j.runAt).toBeInstanceOf(Date);
    const found = await db.job.findUnique({ where: { id: j.id } });
    expect(found?.data).toEqual({ receiptId: "r1" });
    await db.job.delete({ where: { id: j.id } });
  });
});
