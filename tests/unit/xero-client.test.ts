import { describe, it, expect, vi } from "vitest";
import { HttpXeroClient, xeroOAuthConfig } from "@/lib/integrations/xero/client";
import connections from "../fixtures/xero/connections.json";
import accounts from "../fixtures/xero/accounts.json";
import contactsFound from "../fixtures/xero/contacts-found.json";
import contactsEmpty from "../fixtures/xero/contacts-empty.json";
import contactCreate from "../fixtures/xero/contact-create.json";
import invoiceCreate from "../fixtures/xero/invoice-create.json";
import invoiceValidationError from "../fixtures/xero/invoice-validation-error.json";
import invoiceValidationErrorElements from "../fixtures/xero/invoice-validation-error-elements.json";
import invoiceVoid from "../fixtures/xero/invoice-void.json";
import faultAuth from "../fixtures/xero/fault-auth.json";
import faultAlreadyVoided from "../fixtures/xero/fault-already-voided.json";
import faultAlreadyDeleted from "../fixtures/xero/fault-already-deleted.json";
import faultOrgLocked from "../fixtures/xero/fault-org-locked.json";

type FakeResponse = { ok: boolean; status: number; json: () => Promise<unknown> };

function jsonResponse(status: number, body: unknown): FakeResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const TENANT_ID = "tenant-1";

function makeClient(fetchImpl: typeof fetch, onAuthFail: () => Promise<void> = async () => {}) {
  return new HttpXeroClient({
    tenantId: TENANT_ID,
    getAccessToken: async () => "AT",
    onAuthFail,
    fetchImpl,
  });
}

describe("HttpXeroClient", () => {
  it("createInvoice sends the Idempotency-Key header and parses { Invoices: [{ InvoiceID }] }", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse(200, invoiceCreate);
    }) as unknown as typeof fetch;

    const client = makeClient(fetchImpl);
    const result = await client.createInvoice(
      { Type: "ACCPAY", Contact: { ContactID: "c-37" }, LineItems: [] } as never,
      "idem-key-123",
    );

    expect(result).toEqual({ invoiceId: "inv-42" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/Invoices");
    expect(calls[0].url).not.toContain("api.xro/2.0/api.xro/2.0");
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers["Idempotency-Key"]).toBe("idem-key-123");
    expect(headers["xero-tenant-id"]).toBe(TENANT_ID);
    expect(headers.Authorization).toBe("Bearer AT");
    expect(JSON.parse(calls[0].init?.body as string)).toEqual({
      Invoices: [{ Type: "ACCPAY", Contact: { ContactID: "c-37" }, LineItems: [] }],
    });
  });

  it("createInvoice THROWS when the 200 body carries a non-empty ValidationErrors array (the Xero gotcha)", async () => {
    const fetchImpl = (async () => jsonResponse(200, invoiceValidationError)) as unknown as typeof fetch;
    const client = makeClient(fetchImpl);

    await expect(
      client.createInvoice({ Type: "ACCPAY", Contact: { ContactID: "c-37" }, LineItems: [] } as never, "idem-key-123"),
    ).rejects.toThrow(/line item must have a description/);
  });

  it("createInvoice THROWS when the 200 body carries a non-empty top-level Elements[].ValidationErrors array", async () => {
    const fetchImpl = (async () => jsonResponse(200, invoiceValidationErrorElements)) as unknown as typeof fetch;
    const client = makeClient(fetchImpl);

    await expect(
      client.createInvoice({ Type: "ACCPAY", Contact: { ContactID: "c-37" }, LineItems: [] } as never, "idem-key-123"),
    ).rejects.toThrow(/not a valid code/);
  });

  it("voidInvoice posts { Invoices: [{ InvoiceID, Status: 'VOIDED' }] }", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse(200, invoiceVoid);
    }) as unknown as typeof fetch;

    const client = makeClient(fetchImpl);
    await client.voidInvoice("inv-42");

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain("/Invoices");
    expect(JSON.parse(calls[0].init?.body as string)).toEqual({
      Invoices: [{ InvoiceID: "inv-42", Status: "VOIDED" }],
    });
  });

  it("voidInvoice treats an already-voided fault as success (does not throw)", async () => {
    const fetchImpl = (async () => jsonResponse(400, faultAlreadyVoided)) as unknown as typeof fetch;
    const client = makeClient(fetchImpl);

    await expect(client.voidInvoice("inv-42")).resolves.toBeUndefined();
  });

  it("voidInvoice treats an already-deleted fault as success (does not throw)", async () => {
    const fetchImpl = (async () => jsonResponse(400, faultAlreadyDeleted)) as unknown as typeof fetch;
    const client = makeClient(fetchImpl);

    await expect(client.voidInvoice("inv-42")).resolves.toBeUndefined();
  });

  it("voidInvoice does NOT swallow an unrelated 'organisation is locked' fault — it must throw", async () => {
    const fetchImpl = (async () => jsonResponse(400, faultOrgLocked)) as unknown as typeof fetch;
    const client = makeClient(fetchImpl);

    await expect(client.voidInvoice("inv-42")).rejects.toThrow(/organisation is locked/);
  });

  it("a 401 then success calls onAuthFail exactly once and returns the retried result", async () => {
    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      if (call === 1) return jsonResponse(401, faultAuth);
      return jsonResponse(200, invoiceCreate);
    }) as unknown as typeof fetch;

    const onAuthFail = vi.fn(async () => {});
    const client = makeClient(fetchImpl, onAuthFail);

    const result = await client.createInvoice(
      { Type: "ACCPAY", Contact: { ContactID: "c-37" }, LineItems: [] } as never,
      "idem-key-123",
    );

    expect(result).toEqual({ invoiceId: "inv-42" });
    expect(onAuthFail).toHaveBeenCalledTimes(1);
    expect(call).toBe(2);
  });

  it("does not loop past one retry: a second 401 does not call onAuthFail again and throws", async () => {
    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      return jsonResponse(401, faultAuth);
    }) as unknown as typeof fetch;

    const onAuthFail = vi.fn(async () => {});
    const client = makeClient(fetchImpl, onAuthFail);

    await expect(
      client.createInvoice({ Type: "ACCPAY", Contact: { ContactID: "c-37" }, LineItems: [] } as never, "idem-key-123"),
    ).rejects.toThrow(/Token invalid/);
    expect(onAuthFail).toHaveBeenCalledTimes(1);
    expect(call).toBe(2);
  });

  it("getConnections parses the tenant list and does NOT send the xero-tenant-id header", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse(200, connections);
    }) as unknown as typeof fetch;

    const client = makeClient(fetchImpl);
    const result = await client.getConnections();

    expect(result).toEqual([{ tenantId: "tenant-1", tenantName: "Generic Org Co" }]);
    expect(calls[0].url).toBe("https://api.xero.com/connections");
    const headers = calls[0].init?.headers as Record<string, string> | undefined;
    expect(headers?.["xero-tenant-id"]).toBeUndefined();
  });

  it("findContact returns null when Contacts is empty", async () => {
    const fetchImpl = (async () => jsonResponse(200, contactsEmpty)) as unknown as typeof fetch;
    const client = makeClient(fetchImpl);

    const result = await client.findContact("Nobody Inc");
    expect(result).toBeNull();
  });

  it("findContact returns the ContactID when a Contacts row matches, and sends the where filter", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      return jsonResponse(200, contactsFound);
    }) as unknown as typeof fetch;

    const client = makeClient(fetchImpl);
    const result = await client.findContact("Generic Vendor Co");

    expect(result).toEqual({ contactId: "c-37" });
    expect(calls[0]).toContain("/Contacts?where=");
    expect(calls[0]).toContain(encodeURIComponent('Name=="Generic Vendor Co"'));
  });

  it("createContact posts { Contacts: [{ Name, EmailAddress }] } and parses the created ContactID", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse(200, contactCreate);
    }) as unknown as typeof fetch;

    const client = makeClient(fetchImpl);
    const result = await client.createContact("Generic Vendor Co", "billing@generic-vendor.example");

    expect(result).toEqual({ contactId: "c-38" });
    expect(JSON.parse(calls[0].init?.body as string)).toEqual({
      Contacts: [{ Name: "Generic Vendor Co", EmailAddress: "billing@generic-vendor.example" }],
    });
  });

  it("queryAccounts parses Accounts[].{Code,Name}", async () => {
    const fetchImpl = (async () => jsonResponse(200, accounts)) as unknown as typeof fetch;
    const client = makeClient(fetchImpl);

    const result = await client.queryAccounts();
    expect(result).toEqual([
      { code: "200", name: "Sales" },
      { code: "429", name: "Office Supplies" },
      { code: "453", name: "Meals and Entertainment" },
    ]);
  });

  it("requests to non-getConnections endpoints carry the xero-tenant-id header", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse(200, accounts);
    }) as unknown as typeof fetch;

    const client = makeClient(fetchImpl);
    await client.queryAccounts();

    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers["xero-tenant-id"]).toBe(TENANT_ID);
    expect(calls[0].url).toContain("api.xero.com/api.xro/2.0");
  });

  it("throws with the Xero fault Message on a non-401 error status, never the token or tenant header", async () => {
    const fetchImpl = (async () => jsonResponse(400, faultAuth)) as unknown as typeof fetch;
    const client = makeClient(fetchImpl);

    await expect(client.queryAccounts()).rejects.toThrow(/Token invalid/);
    try {
      await client.queryAccounts();
    } catch (err) {
      const message = (err as Error).message;
      expect(message).not.toContain("AT");
      expect(message).not.toContain(TENANT_ID);
    }
  });
});

describe("xeroOAuthConfig", () => {
  it("reads XERO_CLIENT_ID/XERO_CLIENT_SECRET from env and returns Xero's fixed endpoints + scope", () => {
    const origId = process.env.XERO_CLIENT_ID;
    const origSecret = process.env.XERO_CLIENT_SECRET;
    process.env.XERO_CLIENT_ID = "cid";
    process.env.XERO_CLIENT_SECRET = "csecret";
    try {
      const cfg = xeroOAuthConfig();
      expect(cfg.clientId).toBe("cid");
      expect(cfg.clientSecret).toBe("csecret");
      expect(cfg.authorizeUrl).toBe("https://login.xero.com/identity/connect/authorize");
      expect(cfg.tokenUrl).toBe("https://identity.xero.com/connect/token");
      expect(cfg.revokeUrl).toBe("https://identity.xero.com/connect/revocation");
      expect(cfg.scope).toBe("openid profile email accounting.transactions accounting.contacts accounting.settings offline_access");
    } finally {
      process.env.XERO_CLIENT_ID = origId;
      process.env.XERO_CLIENT_SECRET = origSecret;
    }
  });

  it("throws a clear error when XERO_CLIENT_ID/SECRET are unset", () => {
    const origId = process.env.XERO_CLIENT_ID;
    const origSecret = process.env.XERO_CLIENT_SECRET;
    delete process.env.XERO_CLIENT_ID;
    delete process.env.XERO_CLIENT_SECRET;
    try {
      expect(() => xeroOAuthConfig()).toThrow(/XERO_CLIENT_ID|XERO_CLIENT_SECRET/);
    } finally {
      process.env.XERO_CLIENT_ID = origId;
      process.env.XERO_CLIENT_SECRET = origSecret;
    }
  });
});
