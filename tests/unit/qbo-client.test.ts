import { describe, it, expect, vi } from "vitest";
import { HttpQboClient, qboOAuthConfig, qboApiBase } from "@/lib/integrations/quickbooks/client";
import accountsQuery from "../fixtures/qbo/accounts-query.json";
import vendorQueryFound from "../fixtures/qbo/vendor-query-found.json";
import vendorQueryEmpty from "../fixtures/qbo/vendor-query-empty.json";
import vendorCreate from "../fixtures/qbo/vendor-create.json";
import billCreate from "../fixtures/qbo/bill-create.json";
import billDelete from "../fixtures/qbo/bill-delete.json";
import faultAuth from "../fixtures/qbo/fault-auth.json";

type FakeResponse = { ok: boolean; status: number; json: () => Promise<unknown> };

function jsonResponse(status: number, body: unknown): FakeResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const APP_BASE = "https://qbo/v3/company/R1";

describe("HttpQboClient", () => {
  it("createBill sends ?requestid=<id> and ?minorversion=, and parses { Bill: { Id, SyncToken } }", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse(200, billCreate);
    }) as unknown as typeof fetch;

    const client = new HttpQboClient({
      apiBase: APP_BASE,
      getAccessToken: async () => "AT",
      onAuthFail: async () => {},
      fetchImpl,
    });

    const bill = await client.createBill({ VendorRef: { value: "37" }, Line: [] } as never, "req-123");

    expect(bill).toEqual({ id: "42", syncToken: "0", docNumber: "20260824-001-EXP" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain(`${APP_BASE}/bill?`);
    expect(calls[0].url).toContain("requestid=req-123");
    expect(calls[0].url).toContain("minorversion=");
    expect(calls[0].init?.method).toBe("POST");
    expect(JSON.parse(calls[0].init?.body as string)).toEqual({ VendorRef: { value: "37" }, Line: [] });
    expect((calls[0].init?.headers as Record<string, string>)?.Authorization).toBe("Bearer AT");
  });

  it("a 401 then success triggers onAuthFail exactly once and returns the retried result", async () => {
    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      if (call === 1) return jsonResponse(401, faultAuth);
      return jsonResponse(200, billCreate);
    }) as unknown as typeof fetch;

    const onAuthFail = vi.fn(async () => {});

    const client = new HttpQboClient({
      apiBase: APP_BASE,
      getAccessToken: async () => "AT",
      onAuthFail,
      fetchImpl,
    });

    const bill = await client.createBill({ VendorRef: { value: "37" }, Line: [] } as never, "req-123");

    expect(bill.id).toBe("42");
    expect(onAuthFail).toHaveBeenCalledTimes(1);
    expect(call).toBe(2);
  });

  it("does not loop past one retry: a 401 on both attempts calls onAuthFail exactly once and throws", async () => {
    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      return jsonResponse(401, faultAuth);
    }) as unknown as typeof fetch;

    const onAuthFail = vi.fn(async () => {});

    const client = new HttpQboClient({
      apiBase: APP_BASE,
      getAccessToken: async () => "AT",
      onAuthFail,
      fetchImpl,
    });

    await expect(
      client.createBill({ VendorRef: { value: "37" }, Line: [] } as never, "req-123"),
    ).rejects.toThrow(/Token invalid/);
    expect(onAuthFail).toHaveBeenCalledTimes(1);
    expect(call).toBe(2);
  });

  it("deleteBill posts to <apiBase>/bill?operation=delete with { Id, SyncToken }", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse(200, billDelete);
    }) as unknown as typeof fetch;

    const client = new HttpQboClient({
      apiBase: APP_BASE,
      getAccessToken: async () => "AT",
      onAuthFail: async () => {},
      fetchImpl,
    });

    await client.deleteBill("42", "0");

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain(`${APP_BASE}/bill?`);
    expect(calls[0].url).toContain("operation=delete");
    expect(JSON.parse(calls[0].init?.body as string)).toEqual({ Id: "42", SyncToken: "0" });
  });

  it("queryAccounts parses QueryResponse.Account rows", async () => {
    const fetchImpl = (async () => jsonResponse(200, accountsQuery)) as unknown as typeof fetch;
    const client = new HttpQboClient({
      apiBase: APP_BASE,
      getAccessToken: async () => "AT",
      onAuthFail: async () => {},
      fetchImpl,
    });

    const accounts = await client.queryAccounts();
    expect(accounts).toEqual([
      { id: "1", name: "Checking", acctNum: "1000" },
      { id: "2", name: "Meals and Entertainment", acctNum: "6000" },
      { id: "3", name: "Office Supplies", acctNum: undefined },
    ]);
  });

  it("findVendor parses a matching Vendor row", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return jsonResponse(200, vendorQueryFound);
    }) as unknown as typeof fetch;
    const client = new HttpQboClient({
      apiBase: APP_BASE,
      getAccessToken: async () => "AT",
      onAuthFail: async () => {},
      fetchImpl,
    });

    const vendor = await client.findVendor("Acme Co");
    expect(vendor).toEqual({ id: "37", displayName: "Acme Co" });
    expect(calls[0]).toContain(`${APP_BASE}/query?`);
    expect(calls[0]).toContain(encodeURIComponent("Acme Co"));
  });

  it("findVendor returns null when the QueryResponse has no Vendor rows", async () => {
    const fetchImpl = (async () => jsonResponse(200, vendorQueryEmpty)) as unknown as typeof fetch;
    const client = new HttpQboClient({
      apiBase: APP_BASE,
      getAccessToken: async () => "AT",
      onAuthFail: async () => {},
      fetchImpl,
    });

    const vendor = await client.findVendor("Nobody Inc");
    expect(vendor).toBeNull();
  });

  it("createVendor posts DisplayName (+ email) and parses the created Vendor", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse(200, vendorCreate);
    }) as unknown as typeof fetch;
    const client = new HttpQboClient({
      apiBase: APP_BASE,
      getAccessToken: async () => "AT",
      onAuthFail: async () => {},
      fetchImpl,
    });

    const vendor = await client.createVendor("Generic Vendor Co", "billing@generic-vendor.example");
    expect(vendor).toEqual({ id: "38", displayName: "Generic Vendor Co" });
    expect(calls[0].url).toContain(`${APP_BASE}/vendor?`);
    expect(JSON.parse(calls[0].init?.body as string)).toEqual({
      DisplayName: "Generic Vendor Co",
      PrimaryEmailAddr: { Address: "billing@generic-vendor.example" },
    });
  });

  it("throws with the QBO fault message on a non-401 error status", async () => {
    const fetchImpl = (async () => jsonResponse(400, faultAuth)) as unknown as typeof fetch;
    const client = new HttpQboClient({
      apiBase: APP_BASE,
      getAccessToken: async () => "AT",
      onAuthFail: async () => {},
      fetchImpl,
    });

    await expect(client.queryAccounts()).rejects.toThrow(/Token invalid/);
  });
});

describe("qboApiBase", () => {
  it("selects the sandbox host for environment=sandbox", () => {
    expect(qboApiBase("R1", "sandbox")).toBe("https://sandbox-quickbooks.api.intuit.com/v3/company/R1");
  });
  it("selects the production host otherwise", () => {
    expect(qboApiBase("R1", "production")).toBe("https://quickbooks.api.intuit.com/v3/company/R1");
  });
});

describe("qboOAuthConfig", () => {
  it("reads QBO_CLIENT_ID/QBO_CLIENT_SECRET from env and returns Intuit's fixed endpoints", () => {
    const origId = process.env.QBO_CLIENT_ID;
    const origSecret = process.env.QBO_CLIENT_SECRET;
    process.env.QBO_CLIENT_ID = "cid";
    process.env.QBO_CLIENT_SECRET = "csecret";
    try {
      const cfg = qboOAuthConfig();
      expect(cfg.clientId).toBe("cid");
      expect(cfg.clientSecret).toBe("csecret");
      expect(cfg.authorizeUrl).toBe("https://appcenter.intuit.com/connect/oauth2");
      expect(cfg.tokenUrl).toBe("https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer");
      expect(cfg.revokeUrl).toBe("https://developer.api.intuit.com/v2/oauth2/tokens/revoke");
      expect(cfg.scope).toBe("com.intuit.quickbooks.accounting");
    } finally {
      process.env.QBO_CLIENT_ID = origId;
      process.env.QBO_CLIENT_SECRET = origSecret;
    }
  });

  it("throws a clear error when QBO_CLIENT_ID/SECRET are unset", () => {
    const origId = process.env.QBO_CLIENT_ID;
    const origSecret = process.env.QBO_CLIENT_SECRET;
    delete process.env.QBO_CLIENT_ID;
    delete process.env.QBO_CLIENT_SECRET;
    try {
      expect(() => qboOAuthConfig()).toThrow(/QBO_CLIENT_ID|QBO_CLIENT_SECRET/);
    } finally {
      process.env.QBO_CLIENT_ID = origId;
      process.env.QBO_CLIENT_SECRET = origSecret;
    }
  });
});
