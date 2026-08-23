import { describe, it, expect, vi, afterEach } from "vitest";
import { oandaProvider } from "@/lib/fx/oanda";
import { xeProvider } from "@/lib/fx/xe";
import { freecurrencyProvider } from "@/lib/fx/freecurrencyapi";

afterEach(() => vi.unstubAllGlobals());

describe("oandaProvider", () => {
  it("parses a daily average rate", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ quotes: [{ base_currency: "USD", quote_currency: "CAD", average_midpoint: "1.371200" }] }),
    }));
    process.env.OANDA_API_KEY = "test";
    const rate = await oandaProvider.getRate("2026-07-01", "USD", "CAD");
    expect(rate).toBeCloseTo(1.3712, 5);
  });
  it("throws a useful error on failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401, text: async () => "bad key" }));
    await expect(oandaProvider.getRate("2026-07-01", "USD", "CAD")).rejects.toThrow(/OANDA/);
  });
});

describe("xeProvider", () => {
  it("parses a historic rate", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ from: "USD", to: [{ quotecurrency: "CAD", mid: 1.3712 }] }),
    }));
    process.env.XE_API_ID = "id"; process.env.XE_API_KEY = "key";
    const rate = await xeProvider.getRate("2026-07-01", "USD", "CAD");
    expect(rate).toBeCloseTo(1.3712, 5);
  });
});

describe("freecurrencyProvider", () => {
  it("parses a historical rate", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { "2026-07-01": { CAD: 1.4037002525 } } }),
    }));
    process.env.FREECURRENCY_API_KEY = "key";
    const rate = await freecurrencyProvider.getRate("2026-07-01", "USD", "CAD");
    expect(rate).toBeCloseTo(1.4037002525, 5);
  });
  it("throws a useful error when the rate is missing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: { "2026-07-01": {} } }),
    }));
    process.env.FREECURRENCY_API_KEY = "key";
    await expect(freecurrencyProvider.getRate("2026-07-01", "USD", "CAD")).rejects.toThrow(
      /freecurrencyapi returned no usable rate for USD\/CAD on 2026-07-01/
    );
  });
  it("throws a useful error on failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 403, text: async () => "bad key" }));
    await expect(freecurrencyProvider.getRate("2026-07-01", "USD", "CAD")).rejects.toThrow(
      /freecurrencyapi rate lookup failed \(403\)/
    );
  });
});
