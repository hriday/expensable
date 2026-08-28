import crypto from "node:crypto";

// Provider-agnostic OAuth2 module (QuickBooks live-connector, Task 4). Deliberately does NOT
// hardcode any Intuit URL — every endpoint comes in via OAuthProviderConfig, injected by the
// caller (the quickbooks client, Task 5, and the OAuth routes, Task 8). Keeping this generic
// means it's reusable for any future accounting-connector provider without touching this file.
//
// fetchImpl defaults to the global fetch but every network call takes it as a param — that's
// the seam tests inject a mock fetch through, so this module never makes a real network call
// under test.
//
// Never log accessToken/refreshToken/clientSecret/AUTH_SECRET values — only field names when
// auditing (same discipline as src/lib/crypto.ts and connection-store.ts).

export type OAuthProviderConfig = {
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl?: string;
  clientId: string;
  clientSecret: string;
  scope: string;
};

export type TokenResponse = {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: Date;
  refreshExpiresAt?: Date;
};

type FetchImpl = typeof fetch;

function getAuthSecret(): string {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("AUTH_SECRET is not set");
  return secret;
}

export function buildAuthorizeUrl(
  cfg: OAuthProviderConfig & { redirectUri: string },
  state: string,
  opts: { codeChallenge?: string } = {},
): string {
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    scope: cfg.scope,
    redirect_uri: cfg.redirectUri,
    response_type: "code",
    state,
  });
  // PKCE (RFC 7636) — additive: only NetSuite passes a challenge; QBO/Xero pass none and are
  // unaffected.
  if (opts.codeChallenge) {
    params.set("code_challenge", opts.codeChallenge);
    params.set("code_challenge_method", "S256");
  }
  return `${cfg.authorizeUrl}?${params.toString()}`;
}

// CSRF state token: `<nonce>.<base64url(HMAC-SHA256(nonce, AUTH_SECRET))>`. Stateless (no DB
// row) — verifyState just recomputes the HMAC over the nonce and compares in constant time, so
// a caller can round-trip an OAuth `state` param without persisting anything server-side.
export function signState(): string {
  const nonce = crypto.randomBytes(16).toString("base64url");
  const sig = crypto.createHmac("sha256", getAuthSecret()).update(nonce).digest("base64url");
  return `${nonce}.${sig}`;
}

export function verifyState(state: string): boolean {
  const parts = state.split(".");
  if (parts.length !== 2) return false;
  const [nonce, sig] = parts;
  if (!nonce || !sig) return false;

  const expectedSig = crypto.createHmac("sha256", getAuthSecret()).update(nonce).digest("base64url");

  const sigBuf = Buffer.from(sig);
  const expectedBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(sigBuf, expectedBuf);
}

// PKCE (RFC 7636) — NetSuite's OAuth2 token exchange REQUIRES a code_verifier. Additive: QBO and
// Xero don't use PKCE and never pass a challenge/verifier, so their flows are unaffected.
export function pkce(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(48).toString("base64url"); // 64 base64url chars
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

function basicAuthHeader(cfg: OAuthProviderConfig): string {
  return "Basic " + Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64");
}

type TokenGrantResponseBody = {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  x_refresh_token_expires_in?: number;
};

async function postTokenRequest(
  cfg: OAuthProviderConfig,
  body: URLSearchParams,
  fetchImpl: FetchImpl,
  action: string,
): Promise<TokenResponse> {
  const res = await fetchImpl(cfg.tokenUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: basicAuthHeader(cfg),
    },
    body: body.toString(),
  });

  if (!res.ok) {
    // Deliberately do not include response body / token values in the error message.
    throw new Error(`OAuth ${action} failed: ${res.status}`);
  }

  const data = (await res.json()) as TokenGrantResponseBody;
  const now = Date.now();
  const result: TokenResponse = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    accessExpiresAt: new Date(now + data.expires_in * 1000),
  };
  if (data.x_refresh_token_expires_in !== undefined) {
    result.refreshExpiresAt = new Date(now + data.x_refresh_token_expires_in * 1000);
  }
  return result;
}

export async function exchangeCode(
  cfg: OAuthProviderConfig,
  code: string,
  redirectUri: string,
  fetchImpl: FetchImpl = fetch,
  opts: { codeVerifier?: string } = {},
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
  });
  // PKCE — additive: only NetSuite sends a verifier; QBO/Xero call sites omit it, unaffected.
  if (opts.codeVerifier) body.set("code_verifier", opts.codeVerifier);
  return postTokenRequest(cfg, body, fetchImpl, "code exchange");
}

export async function refresh(
  cfg: OAuthProviderConfig,
  refreshToken: string,
  fetchImpl: FetchImpl = fetch,
): Promise<TokenResponse> {
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });
  return postTokenRequest(cfg, body, fetchImpl, "token refresh");
}

export async function revoke(
  cfg: OAuthProviderConfig,
  token: string,
  fetchImpl: FetchImpl = fetch,
): Promise<void> {
  if (!cfg.revokeUrl) throw new Error("OAuth revoke failed: no revokeUrl configured");

  // Unlike the token endpoint, Intuit's revoke endpoint expects a JSON body (not
  // form-urlencoded) — confirmed against Intuit's official intuit-oauth client. This module's
  // only consumer is QuickBooks, so this is hardcoded rather than made configurable (YAGNI).
  const res = await fetchImpl(cfg.revokeUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: basicAuthHeader(cfg),
    },
    body: JSON.stringify({ token }),
  });

  if (!res.ok) {
    throw new Error(`OAuth revoke failed: ${res.status}`);
  }
}
