// Shared constants/helpers for the NetSuite OAuth routes. NetSuite requires PKCE, so besides the
// signed CSRF state cookie (like Xero) we also stash the PKCE code_verifier in a second httpOnly
// cookie for the callback to replay. Mirrors src/lib/integrations/xero/oauth-routes.ts otherwise.
export const STATE_COOKIE = "netsuite_oauth_state";
export const PKCE_COOKIE = "netsuite_pkce_verifier";
export const STATE_COOKIE_MAX_AGE_SECONDS = 600; // 10 minutes — long enough for the NetSuite consent screen

// Derived from APP_URL (falling back to AUTH_URL), matching every other route that needs the
// app's own absolute origin — NOT the incoming Host header, which is attacker-controllable.
export function callbackRedirectUri(): string {
  const base = process.env.APP_URL ?? process.env.AUTH_URL ?? "";
  return `${base}/api/finance/integrations/netsuite/callback`;
}
