/**
 * Minimal Microsoft Graph REST client for the mailbox poller (src/lib/mailbox-poll.ts).
 * App-only (client-credentials) auth over plain `fetch` - no new dependency. Reuses the
 * Entra app registration already configured for sign-in (`AUTH_MICROSOFT_ENTRA_ID_ID` /
 * `_SECRET`), with the tenant id parsed from `AUTH_MICROSOFT_ENTRA_ID_ISSUER`
 * (`https://login.microsoftonline.com/<TENANT_GUID>/v2.0`).
 */

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";
// Refresh proactively 5 minutes before expiry rather than waiting for a 401 - keeps the
// common path free of an extra round trip while the 401-retry in graphFetch still covers
// clock skew / an out-of-band token revocation.
const REFRESH_SKEW_MS = 5 * 60 * 1000;
// A hung Graph call (token endpoint or API) must not be able to stall a poll indefinitely -
// pollMailbox runs on a fixed schedule (poll-inbox worker, concurrency 1; see
// src/lib/queue.ts's workerConcurrency), so a request that never resolves would otherwise
// block every subsequent scheduled poll behind it.
const REQUEST_TIMEOUT_MS = 30_000;

type CachedToken = { accessToken: string; expiresAt: number };

let cachedToken: CachedToken | null = null;
// Single-flight guard: concurrent graphFetch calls that all find the cache stale must
// share one token request rather than each firing their own.
let inFlightRefresh: Promise<string> | null = null;

/**
 * Extracts the tenant GUID path segment from AUTH_MICROSOFT_ENTRA_ID_ISSUER. Returns null
 * (never throws) when the issuer is missing or doesn't match the expected shape - callers
 * treat that as "Graph isn't configured", the same keyless-skip convention used by
 * sendEmail/sendSms, rather than a startup-time failure.
 */
function tenantId(): string | null {
  const issuer = process.env.AUTH_MICROSOFT_ENTRA_ID_ISSUER ?? "";
  const match = issuer.match(/^https:\/\/login\.microsoftonline\.com\/([0-9a-fA-F-]{36})\/v2\.0\/?$/);
  return match ? match[1] : null;
}

/**
 * True when the mailbox poller has everything it needs: a destination mailbox, the shared
 * Entra app credentials, a parseable tenant id, and the feature flag on. Mirrors the
 * keyless-skip convention elsewhere in the codebase - never throws, just reports readiness.
 */
export function graphEnabled(): boolean {
  if (process.env.EMAIL_POLL_ENABLED !== "1") return false;
  if (!process.env.RECEIPTS_MAILBOX) return false;
  if (!process.env.AUTH_MICROSOFT_ENTRA_ID_ID || !process.env.AUTH_MICROSOFT_ENTRA_ID_SECRET) return false;
  if (!tenantId()) return false;
  return true;
}

/**
 * Names which piece(s) of Graph config are missing/malformed, for the one-time startup
 * warning `pollMailbox` logs when `EMAIL_POLL_ENABLED=1` but `graphEnabled()` is false
 * (e.g. the mailbox var was never set after flipping the flag on). Only ever names *which*
 * env var is absent/wrong-shaped - never a value, so nothing secret (client secret) can
 * leak into logs. Empty array when `graphEnabled()` is true.
 */
export function graphMissingConfigReasons(): string[] {
  const reasons: string[] = [];
  if (!process.env.RECEIPTS_MAILBOX) reasons.push("RECEIPTS_MAILBOX is not set");
  if (!process.env.AUTH_MICROSOFT_ENTRA_ID_ID) reasons.push("AUTH_MICROSOFT_ENTRA_ID_ID is not set");
  if (!process.env.AUTH_MICROSOFT_ENTRA_ID_SECRET) reasons.push("AUTH_MICROSOFT_ENTRA_ID_SECRET is not set");
  if (!tenantId()) reasons.push("AUTH_MICROSOFT_ENTRA_ID_ISSUER is missing or not in the expected https://login.microsoftonline.com/<tenant-guid>/v2.0 format");
  return reasons;
}

/**
 * `fetch` wrapped with a hard `REQUEST_TIMEOUT_MS` deadline (an `AbortController` driven by
 * `setTimeout` - rather than calling `AbortSignal.timeout` directly - so tests can fake the
 * timer it's built on) and uniform error wrapping: any rejection (a real network error or
 * our own abort) surfaces as a `graph: ...`-prefixed `Error`, matching the `/graph/` shape
 * `graphFetch` documents below.
 */
async function timedFetch(url: string, init: RequestInit): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    const reason = controller.signal.aborted ? `timed out after ${REQUEST_TIMEOUT_MS}ms` : err instanceof Error ? err.message : "network error";
    throw new Error(`graph: request failed (${reason}) for ${url}`);
  } finally {
    clearTimeout(timer);
  }
}

async function requestNewToken(): Promise<string> {
  const tenant = tenantId();
  if (!tenant) throw new Error("graph: missing/malformed AUTH_MICROSOFT_ENTRA_ID_ISSUER");

  const body = new URLSearchParams({
    client_id: process.env.AUTH_MICROSOFT_ENTRA_ID_ID ?? "",
    client_secret: process.env.AUTH_MICROSOFT_ENTRA_ID_SECRET ?? "",
    scope: "https://graph.microsoft.com/.default",
    grant_type: "client_credentials",
  });

  const res = await timedFetch(`https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) {
    throw new Error(`graph: token request failed (status ${res.status})`);
  }
  const json = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { accessToken: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 };
  return json.access_token;
}

async function getToken(forceFresh = false): Promise<string> {
  if (forceFresh) cachedToken = null;
  if (cachedToken && cachedToken.expiresAt - REFRESH_SKEW_MS > Date.now()) {
    return cachedToken.accessToken;
  }
  if (!inFlightRefresh) {
    inFlightRefresh = requestNewToken().finally(() => {
      inFlightRefresh = null;
    });
  }
  return inFlightRefresh;
}

/**
 * Issues an authenticated call against `https://graph.microsoft.com/v1.0<path>`, attaching
 * a cached app-only bearer token (refreshed 5 minutes before expiry; concurrent refreshes
 * are single-flighted). On a 401 - an expired/revoked token slipping past the cache -
 * retries exactly once with a forced-fresh token. Any other non-2xx response, a second 401,
 * or a request (token or API call) that doesn't complete within `REQUEST_TIMEOUT_MS`,
 * throws (error message matches `/graph/` so failures are easy to grep out of logs).
 * Callers that poll a batch of messages should catch per-item so one Graph failure doesn't
 * abort the whole batch.
 */
export async function graphFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const url = path.startsWith("http") ? path : `${GRAPH_BASE}${path}`;

  const attempt = async (forceFresh: boolean): Promise<Response> => {
    const token = await getToken(forceFresh);
    return timedFetch(url, {
      ...init,
      headers: { ...(init.headers ?? {}), Authorization: `Bearer ${token}` },
    });
  };

  let res = await attempt(false);
  if (res.status === 401) {
    res = await attempt(true);
  }
  if (!res.ok) {
    throw new Error(`graph: request failed (status ${res.status}) for ${path}`);
  }
  return res;
}
