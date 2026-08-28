import { describe, it, expect, vi } from "vitest";
import { HttpNetSuiteClient, accountHost } from "@/lib/integrations/netsuite/client";

describe("accountHost", () => {
  it("lowercases and turns _ into - for the URL host", () => {
    expect(accountHost("1234567")).toBe("1234567");
    expect(accountHost("1234567_SB1")).toBe("1234567-sb1");
  });
});

function fakeFetch(responses: Array<{ ok?: boolean; status?: number; json?: unknown }>) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const impl = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = responses.shift() ?? { ok: true, status: 200, json: {} };
    return {
      ok: r.ok ?? true,
      status: r.status ?? 200,
      json: async () => r.json ?? {},
      text: async () => "",
      headers: { get: () => null },
    } as unknown as Response;
  });
  return { impl: impl as unknown as typeof fetch, calls };
}

describe("HttpNetSuiteClient", () => {
  it("upserts a vendor bill by external id via PUT eid: and returns the id, never logs the token", async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((...a) => logs.push(a.join(" ")));
    const { impl, calls } = fakeFetch([{ ok: true, status: 200, json: { id: "9001" } }]);
    const client = new HttpNetSuiteClient({
      accountId: "1234567_SB1",
      getAccessToken: async () => "SECRET_TOKEN",
      onAuthFail: async () => {},
      fetchImpl: impl,
    });
    const ref = await client.upsertVendorBill("ext-abc", { entity: { id: "42" } });
    expect(ref.id).toBe("9001");
    expect(calls[0].url).toBe("https://1234567-sb1.suitetalk.api.netsuite.com/services/rest/record/v1/vendorBill/eid:ext-abc");
    expect((calls[0].init?.method ?? "").toUpperCase()).toBe("PUT");
    expect(logs.join("\n")).not.toContain("SECRET_TOKEN");
    spy.mockRestore();
  });

  it("deletes a vendor bill by internal id via DELETE", async () => {
    const { impl, calls } = fakeFetch([{ ok: true, status: 204 }]);
    const client = new HttpNetSuiteClient({ accountId: "1234567", getAccessToken: async () => "t", onAuthFail: async () => {}, fetchImpl: impl });
    await client.deleteVendorBill("9001");
    expect(calls[0].url).toBe("https://1234567.suitetalk.api.netsuite.com/services/rest/record/v1/vendorBill/9001");
    expect((calls[0].init?.method ?? "").toUpperCase()).toBe("DELETE");
  });

  it("refreshes on a 401 then retries once", async () => {
    let refreshed = false;
    const { impl, calls } = fakeFetch([{ ok: false, status: 401 }, { ok: true, status: 200, json: { id: "7" } }]);
    const client = new HttpNetSuiteClient({
      accountId: "1234567",
      getAccessToken: async () => "t",
      onAuthFail: async () => { refreshed = true; },
      fetchImpl: impl,
    });
    const ref = await client.upsertVendorBill("e", { entity: { id: "1" } });
    expect(refreshed).toBe(true);
    expect(calls).toHaveLength(2);
    expect(ref.id).toBe("7");
  });
});
