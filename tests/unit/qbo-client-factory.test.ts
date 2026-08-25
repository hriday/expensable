import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// Mocks the two real boundaries qboClientForActiveConnection wires together, so this test
// exercises only the factory's own logic (refresh-on-401 → persist rotated tokens → retry, or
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
import { qboClientForActiveConnection } from "@/lib/integrations/quickbooks/client";
import billCreate from "../fixtures/qbo/bill-create.json";
import faultAuth from "../fixtures/qbo/fault-auth.json";

type FakeResponse = { ok: boolean; status: number; json: () => Promise<unknown> };
function jsonResponse(status: number, body: unknown): FakeResponse {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const STORED_CONNECTION = {
  id: "conn-1",
  provider: "quickbooks",
  realmId: "R1",
  accessToken: "AT-OLD",
  refreshToken: "RT-OLD",
  accessExpiresAt: new Date(Date.now() + 3600e3),
  refreshExpiresAt: null,
  status: "connected",
};

describe("qboClientForActiveConnection", () => {
  const origClientId = process.env.QBO_CLIENT_ID;
  const origClientSecret = process.env.QBO_CLIENT_SECRET;

  beforeEach(() => {
    vi.mocked(getConnection).mockReset();
    vi.mocked(updateTokens).mockReset();
    vi.mocked(markExpired).mockReset();
    vi.mocked(refresh).mockReset();
    // onAuthFail calls the real qboOAuthConfig(), which requires these to be set.
    process.env.QBO_CLIENT_ID = "cid";
    process.env.QBO_CLIENT_SECRET = "csecret";
  });

  afterEach(() => {
    process.env.QBO_CLIENT_ID = origClientId;
    process.env.QBO_CLIENT_SECRET = origClientSecret;
  });

  it("on a 401: refreshes with the STORED refresh token, persists rotated tokens via updateTokens(connectionId, ...), and the retried request succeeds", async () => {
    vi.mocked(getConnection).mockResolvedValue(STORED_CONNECTION);
    const rotated = { accessToken: "AT-NEW", refreshToken: "RT-NEW", accessExpiresAt: new Date(Date.now() + 3600e3) };
    vi.mocked(refresh).mockResolvedValue(rotated);

    let call = 0;
    const fetchImpl = (async () => {
      call += 1;
      if (call === 1) return jsonResponse(401, faultAuth);
      return jsonResponse(200, billCreate);
    }) as unknown as typeof fetch;

    const client = await qboClientForActiveConnection(fetchImpl);
    const bill = await client.createBill({ VendorRef: { value: "37" }, Line: [] } as never, "req-123");

    expect(bill.id).toBe("42");
    expect(call).toBe(2);

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(vi.mocked(refresh).mock.calls[0][1]).toBe("RT-OLD"); // the STORED refresh token, not a hardcoded/wrong one
    expect(vi.mocked(refresh).mock.calls[0][2]).toBe(fetchImpl);

    expect(updateTokens).toHaveBeenCalledTimes(1);
    expect(updateTokens).toHaveBeenCalledWith("conn-1", rotated); // correct connection id

    expect(markExpired).not.toHaveBeenCalled();
  });

  it("when oauth.refresh fails: marks the connection expired (with the correct connection id) and rethrows", async () => {
    vi.mocked(getConnection).mockResolvedValue(STORED_CONNECTION);
    const refreshError = new Error("OAuth token refresh failed: 400");
    vi.mocked(refresh).mockRejectedValue(refreshError);

    const fetchImpl = (async () => jsonResponse(401, faultAuth)) as unknown as typeof fetch;

    const client = await qboClientForActiveConnection(fetchImpl);

    await expect(
      client.createBill({ VendorRef: { value: "37" }, Line: [] } as never, "req-123"),
    ).rejects.toThrow(refreshError.message);

    expect(markExpired).toHaveBeenCalledTimes(1);
    expect(markExpired).toHaveBeenCalledWith("conn-1");
    expect(updateTokens).not.toHaveBeenCalled();
  });
});
