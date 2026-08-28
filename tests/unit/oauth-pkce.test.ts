import { describe, it, expect, vi } from "vitest";
import crypto from "node:crypto";
import { pkce, buildAuthorizeUrl, exchangeCode } from "@/lib/integrations/oauth";

const cfg = {
  authorizeUrl: "https://acct.app.netsuite.com/app/login/oauth2/authorize.nl",
  tokenUrl: "https://acct.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token",
  clientId: "cid",
  clientSecret: "secret",
  scope: "rest_webservices",
};

describe("pkce", () => {
  it("produces a verifier and its S256 challenge", () => {
    const { verifier, challenge } = pkce();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    const expected = crypto.createHash("sha256").update(verifier).digest("base64url");
    expect(challenge).toBe(expected);
    expect(pkce().verifier).not.toBe(verifier); // random each call
  });
});

describe("buildAuthorizeUrl PKCE", () => {
  it("omits code_challenge when no opts (QBO/Xero behavior unchanged)", () => {
    const url = buildAuthorizeUrl({ ...cfg, redirectUri: "https://app/cb" }, "st");
    expect(url).not.toContain("code_challenge");
    expect(url).toContain("state=st");
  });
  it("includes code_challenge + S256 when given", () => {
    const url = buildAuthorizeUrl({ ...cfg, redirectUri: "https://app/cb" }, "st", { codeChallenge: "CHAL" });
    expect(url).toContain("code_challenge=CHAL");
    expect(url).toContain("code_challenge_method=S256");
  });
});

describe("exchangeCode PKCE", () => {
  function fetchCapture() {
    const bodies: string[] = [];
    const impl = vi.fn(async (_u: string, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      return { ok: true, status: 200, json: async () => ({ access_token: "a", refresh_token: "r", expires_in: 3600 }) } as unknown as Response;
    });
    return { impl: impl as unknown as typeof fetch, bodies };
  }
  it("omits code_verifier when no opts", async () => {
    const { impl, bodies } = fetchCapture();
    await exchangeCode(cfg, "code1", "https://app/cb", impl);
    expect(bodies[0]).not.toContain("code_verifier");
    expect(bodies[0]).toContain("grant_type=authorization_code");
  });
  it("includes code_verifier when given", async () => {
    const { impl, bodies } = fetchCapture();
    await exchangeCode(cfg, "code1", "https://app/cb", impl, { codeVerifier: "VER123" });
    expect(bodies[0]).toContain("code_verifier=VER123");
  });
});
