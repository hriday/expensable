// Shared constants/helpers for the Xero OAuth routes (connect/callback/disconnect, Task 6) —
// kept out of the route files themselves so connect and callback derive the exact same
// redirect_uri (Xero requires the authorize-time and token-exchange-time redirect_uri to match
// byte-for-byte) and use the same cookie name/lifetime. Mirrors
// src/lib/integrations/quickbooks/oauth-routes.ts.
export const STATE_COOKIE = "xero_oauth_state";
export const STATE_COOKIE_MAX_AGE_SECONDS = 600; // 10 minutes — just long enough for the Xero consent screen

// Derived from APP_URL (falling back to AUTH_URL), matching every other route in this codebase
// that needs the app's own absolute origin (see src/lib/api-route.ts's appOrigin()) — NOT from
// the incoming request's Host header, which is attacker-controllable.
export function callbackRedirectUri(): string {
  const base = process.env.APP_URL ?? process.env.AUTH_URL ?? "";
  return `${base}/api/finance/integrations/xero/callback`;
}
