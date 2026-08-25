import { describe, it, expect, vi } from "vitest";
import { buildAuthorizeUrl, signState, verifyState, exchangeCode, refresh, revoke } from "@/lib/integrations/oauth";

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
  it("rejects a same-length tampered signature (exercises timingSafeEqual, not just length check)", () => {
    const s = signState();
    const [nonce, sig] = s.split(".");
    const flippedChar = sig[0] === "a" ? "b" : "a";
    const tampered = `${nonce}.${flippedChar}${sig.slice(1)}`;
    expect(tampered.length).toBe(s.length);
    expect(verifyState(tampered)).toBe(false);
  });
  it("exchanges a code via the injected fetch", async () => {
    const fakeFetch = (async () => ({ ok: true, json: async () => ({ access_token: "AT", refresh_token: "RT",
      expires_in: 3600, x_refresh_token_expires_in: 8640000 }) })) as unknown as typeof fetch;
    const t = await exchangeCode({ ...cfg }, "code", "https://app/cb", fakeFetch);
    expect(t.accessToken).toBe("AT"); expect(t.refreshToken).toBe("RT");
    expect(t.accessExpiresAt.getTime()).toBeGreaterThan(Date.now());
  });
  it("refreshes a token via the injected fetch", async () => {
    const fakeFetch = (async () => ({ ok: true, json: async () => ({ access_token: "AT2", refresh_token: "RT2",
      expires_in: 1800 }) })) as unknown as typeof fetch;
    const t = await refresh({ ...cfg }, "RT", fakeFetch);
    expect(t.accessToken).toBe("AT2");
    expect(t.refreshToken).toBe("RT2");
    expect(t.accessExpiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(t.refreshExpiresAt).toBeUndefined();
  });
  it("revokes a token with a JSON body (Intuit requires JSON, not form-urlencoded)", async () => {
    const fetchSpy = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    await revoke({ ...cfg, revokeUrl: "https://auth.example/revoke" }, "TOKEN", fetchSpy as unknown as typeof fetch);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, opts] = fetchSpy.mock.calls[0];
    expect(url).toBe("https://auth.example/revoke");
    expect((opts as RequestInit).headers).toMatchObject({ "Content-Type": "application/json" });
    expect((opts as RequestInit).body).toBe(JSON.stringify({ token: "TOKEN" }));
  });
});
