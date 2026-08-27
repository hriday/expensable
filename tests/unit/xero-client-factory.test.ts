import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mocks the two real boundaries xeroClientForActiveConnection wires together, so this test
// exercises only the factory's own logic (refresh-on-401 -> persist rotated tokens -> retry, or
// mark expired on refresh failure) without touching the DB or the network.
vi.mock("@/lib/integrations/connection-store", () => ({
  getConnection: vi.fn(),
  updateTokens: vi.fn(),
  markExpired: vi.fn(),
}));
vi.mock("@/lib/integrations/oauth", () => ({
  refresh: vi.fn(),
}));

import { getConnection, updateTokens, markExpired } from "@/lib/integrations/connection-store";
import { refresh } from "@/lib/integrations/oauth";
import { xeroClientForActiveConnection } from "@/lib/integrations/xero/client";
import invoiceCreate from "../fixtures/xero/invoice-create.json";
import faultAuth from "../fixtures/xero/fault-auth.json";

type FakeResponse = { ok: boolean; status: number; json: () => Promise<unknown> };
function jsonResponse(status: number, body: unknown): FakeResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const STORED_CONNECTION = {
  id: "conn-1",
  provider: "xero",
  realmId: "tenant-1",
  accessToken: "AT-OLD",
  refreshToken: "RT-OLD",
  accessExpiresAt: new Date(Date.now() + 3600e3),
  refreshExpiresAt: null,
  status: "connected",
  orgName: null,
};

describe("xeroClientForActiveConnection", () => {
  const origClientId = process.env.XERO_CLIENT_ID;
  const origClientSecret = process.env.XERO_CLIENT_SECRET;

  beforeEach(() => {
    vi.mocked(getConnection).mockReset();
    vi.mocked(updateTokens).mockReset();
    vi.mocked(markExpired).mockReset();
    vi.mocked(refresh).mockReset();
    // onAuthFail calls the real xeroOAuthConfig(), which requires these to be set.
    process.env.XERO_CLIENT_ID = "cid";
    process.env.XERO_CLIENT_SECRET = "csecret";
  });

  afterEach(() => {
    process.env.XERO_CLIENT_ID = origClientId;
    process.env.XERO_CLIENT_SECRET = origClientSecret;
  });

  it("uses the stored connection's realmId as the tenantId", async () => {
    vi.mocked(getConnection).mockResolvedValue(STORED_CONNECTION);
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return jsonResponse(200, invoiceCreate);
    }) as unknown as typeof fetch;

    const client = await xeroClientForActiveConnection(fetchImpl);
    await client.createInvoice({ Type: "ACCPAY", Contact: {}, LineItems: [] } as never, "idem-1");

    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers["xero-tenant-id"]).toBe("tenant-1");
  });

  it("on a 401: refreshes with the STORED refresh token, persists rotated tokens via updateTokens(connectionId, ...), and the retried request succeeds", async () => {
    vi.mocked(getConnection).mockResolvedValue(STORED_CONNECTION);
    const rotated = { accessToken: "AT-NEW", refreshToken: "RT-NEW", accessExpiresAt: new Date(Date.now() + 3600e3) };
    vi.mocked(refresh).mockResolvedValue(rotated);

    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      if (call === 1) return jsonResponse(401, faultAuth);
      return jsonResponse(200, invoiceCreate);
    }) as unknown as typeof fetch;

    const client = await xeroClientForActiveConnection(fetchImpl);
    const result = await client.createInvoice({ Type: "ACCPAY", Contact: {}, LineItems: [] } as never, "idem-1");

    expect(result).toEqual({ invoiceId: "inv-42" });
    expect(call).toBe(2);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(vi.mocked(refresh).mock.calls[0][1]).toBe("RT-OLD"); // the STORED refresh token
    expect(vi.mocked(refresh).mock.calls[0][2]).toBe(fetchImpl);

    expect(updateTokens).toHaveBeenCalledTimes(1);
    expect(updateTokens).toHaveBeenCalledWith("conn-1", rotated);

    expect(markExpired).not.toHaveBeenCalled();
  });

  it("when oauth.refresh fails: marks the connection expired (with the correct connection id) and rethrows", async () => {
    vi.mocked(getConnection).mockResolvedValue(STORED_CONNECTION);
    const refreshError = new Error("OAuth token refresh failed: 400");
    vi.mocked(refresh).mockRejectedValue(refreshError);

    const fetchImpl = (async () => jsonResponse(401, faultAuth)) as unknown as typeof fetch;

    const client = await xeroClientForActiveConnection(fetchImpl);

    await expect(
      client.createInvoice({ Type: "ACCPAY", Contact: {}, LineItems: [] } as never, "idem-1"),
    ).rejects.toThrow(refreshError.message);

    expect(markExpired).toHaveBeenCalledTimes(1);
    expect(markExpired).toHaveBeenCalledWith("conn-1");
    expect(updateTokens).not.toHaveBeenCalled();
  });

  it("throws a clear error when there is no active Xero connection", async () => {
    vi.mocked(getConnection).mockResolvedValue(null);
    await expect(xeroClientForActiveConnection()).rejects.toThrow(/No active Xero connection/);
  });
});
