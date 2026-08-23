import { describe, it, expect } from "vitest";
import { createSizeGuard, startInboundSmtp } from "@/inbound-smtp";

describe("createSizeGuard", () => {
  it("admits chunks while the running total stays at or under the cap", () => {
    const guard = createSizeGuard(100);
    expect(guard.admit(40)).toBe(true);
    expect(guard.admit(60)).toBe(true); // total 100, exactly at the cap - still admitted
    expect(guard.overLimit).toBe(false);
  });

  it("flips to overLimit on the chunk that crosses the cap, and never admits again", () => {
    const guard = createSizeGuard(100);
    expect(guard.admit(60)).toBe(true);
    expect(guard.admit(50)).toBe(false); // total 110 > 100
    expect(guard.overLimit).toBe(true);

    // Every subsequent chunk - however small - must also be rejected: this is what lets
    // the caller keep discarding (never re-buffering) for the rest of a large message.
    expect(guard.admit(1)).toBe(false);
    expect(guard.admit(1_000_000)).toBe(false);
    expect(guard.overLimit).toBe(true);
  });

  it("a single chunk larger than the cap is rejected immediately", () => {
    const guard = createSizeGuard(100);
    expect(guard.admit(500)).toBe(false);
    expect(guard.overLimit).toBe(true);
  });
});

// M11: the SMTP listener previously accepted unlimited concurrent connections - 200 slow,
// deliberately-slow-drip DATA streams could retain several GB in this process (which also
// hosts Chromium for the email-body PDF render), with no credential needed.
describe("startInboundSmtp (M11: bounded concurrent connections / idle sockets)", () => {
  it("sets maxClients and socketTimeout on the underlying SMTPServer", async () => {
    const server = startInboundSmtp(0); // port 0 - OS-assigned ephemeral port, closed below
    try {
      expect((server as unknown as { options: Record<string, unknown> }).options.maxClients).toBe(20);
      expect((server as unknown as { options: Record<string, unknown> }).options.socketTimeout).toBe(30_000);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
