import { describe, it, expect } from "vitest";
import { buildAuthorizeUrl, signState, verifyState, exchangeCode } from "@/lib/integrations/oauth";

const cfg = { authorizeUrl: "https://auth.example/authorize", tokenUrl: "https://auth.example/token",
  clientId: "cid", clientSecret: "secret", scope: "acct" };

describe("oauth", () => {
  it("builds an authorize url with state + scope + redirect", () => {
    const url = buildAuthorizeUrl({ ...cfg, redirectUri: "https://app/cb" }, "STATE");
    expect(url).toContain("client_id=cid");
    expect(url).toContain("scope=acct");
    expect(url).toContain("state=STATE");
    expect(url).toContain("response_type=code");
  });
  it("round-trips a signed state and rejects tampering", () => {
    const s = signState();
    expect(verifyState(s)).toBe(true);
    expect(verifyState(s + "x")).toBe(false);
  });
  it("exchanges a code via the injected fetch", async () => {
    const fakeFetch = (async () => ({ ok: true, json: async () => ({ access_token: "AT", refresh_token: "RT",
      expires_in: 3600, x_refresh_token_expires_in: 8640000 }) })) as unknown as typeof fetch;
    const t = await exchangeCode({ ...cfg }, "code", "https://app/cb", fakeFetch);
    expect(t.accessToken).toBe("AT"); expect(t.refreshToken).toBe("RT");
    expect(t.accessExpiresAt.getTime()).toBeGreaterThan(Date.now());
  });
});
