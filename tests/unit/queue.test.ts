import { describe, it, expect, vi, afterEach } from "vitest";
import { QUEUE_SCAN, QUEUE_FX, QUEUE_EMAIL, QUEUE_NOTIFY, QUEUE_BUILD_ARCHIVE, QUEUE_POLL_INBOX, workerConcurrency, resolvePollIntervalSec } from "@/lib/queue";

describe("workerConcurrency", () => {
  it("poll-inbox runs at concurrency 1 - overlapping polls would double-create receipts via the PENDING-row reprocess path", () => {
    expect(workerConcurrency(QUEUE_POLL_INBOX)).toBe(1);
  });

  it("every other queue keeps the default concurrency of 2", () => {
    for (const q of [QUEUE_SCAN, QUEUE_FX, QUEUE_EMAIL, QUEUE_NOTIFY, QUEUE_BUILD_ARCHIVE]) {
      expect(workerConcurrency(q)).toBe(2);
    }
  });
});

describe("resolvePollIntervalSec", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("passes through a valid positive interval", () => {
    expect(resolvePollIntervalSec("90")).toBe(90);
  });

  it("defaults to 60 when unset", () => {
    expect(resolvePollIntervalSec(undefined)).toBe(60);
  });

  it.each([["0"], ["-5"], ["not-a-number"], ["NaN"], ["Infinity"]])("falls back to 60 with a warning for invalid value %s", (raw) => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(resolvePollIntervalSec(raw)).toBe(60);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0][0]).toContain("EMAIL_POLL_INTERVAL_SEC");
  });

  it("does not warn for a valid value", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    resolvePollIntervalSec("30");
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
