import { describe, it, expect } from "vitest";
import { toBullJobsOptions } from "@/lib/queue/bullmq-driver";

describe("toBullJobsOptions", () => {
  it("maps JobOpts to BullMQ JobsOptions", () => {
    expect(toBullJobsOptions({ attempts: 3, backoffMs: 5000, removeOnComplete: 100, removeOnFail: 500 })).toEqual({
      attempts: 3,
      backoff: { type: "exponential", delay: 5000 },
      removeOnComplete: 100,
      removeOnFail: 500,
    });
  });
  it("omits backoff when backoffMs is absent/zero and passes delay", () => {
    expect(toBullJobsOptions({ removeOnComplete: 20, removeOnFail: 50, delayMs: 1000 })).toEqual({
      removeOnComplete: 20,
      removeOnFail: 50,
      delay: 1000,
    });
  });
});
