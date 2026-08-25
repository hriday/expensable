// QboClient — the ONLY module in this codebase that talks to the Intuit QuickBooks Online API
// (QuickBooks live-connector, Task 5). Every later task (mapping, adapter) depends on this
// interface and never calls `fetch` directly against Intuit — that keeps the Intuit boundary
// mockable in every other test (no network in any test suite except this file's).
//
// Endpoints/shapes pinned against Intuit's current docs (context7 /websites/developer_intuit_app_developer_qbo,
// verified 2026-08-25):
//   - API base: prod  https://quickbooks.api.intuit.com/v3/company/<realmId>
//               sandbox https://sandbox-quickbooks.api.intuit.com/v3/company/<realmId>
//   - minorversion: 75 (current stable minor version at implementation time)
//   - Create Bill:  POST <base>/bill?minorversion=<v>&requestid=<id>          -> { Bill: { Id, SyncToken, ... } }
//   - Query:        GET  <base>/query?query=<SQL>&minorversion=<v>            -> { QueryResponse: { Account|Vendor: [...] } }
//   - Create Vendor: POST <base>/vendor?minorversion=<v>                       -> { Vendor: { Id, DisplayName, ... } }
//   - Delete Bill:  POST <base>/bill?operation=delete&minorversion=<v>   body { Id, SyncToken }
//
// Never log accessToken/refreshToken/clientSecret values — only field names when auditing (same
// discipline as connection-store.ts / oauth.ts).
import type { OAuthProviderConfig } from "@/lib/integrations/oauth";
import { refresh as oauthRefresh } from "@/lib/integrations/oauth";
import { getConnection, updateTokens, markExpired } from "@/lib/integrations/connection-store";

export type QboAccount = { id: string; acctNum?: string; name: string };
export type QboVendor = { id: string; displayName: string };
export type QboBill = { id: string; syncToken: string; docNumber?: string };
// Structural type: the Bill JSON body sent to Intuit's create-bill endpoint. Left loose here —
// the mapping task (Task 6) owns building this object's actual fields (VendorRef, Line,
// GlobalTaxCalculation, PrivateNote, ...).
export type QboBillInput = Record<string, unknown>;

export interface QboClient {
  queryAccounts(): Promise<QboAccount[]>;
  findVendor(nameOrEmail: string): Promise<QboVendor | null>;
  createVendor(displayName: string, email?: string): Promise<QboVendor>;
  createBill(bill: QboBillInput, requestId: string): Promise<QboBill>;
  deleteBill(id: string, syncToken: string): Promise<void>;
}

// Pinned against Intuit's "minor versions" doc — bump deliberately, not silently, when Intuit
// deprecates this version.
const MINOR_VERSION = "75";

type FetchImpl = typeof fetch;

type QboAccountRow = { Id: string; AcctNum?: string; Name: string };
type QboVendorRow = { Id: string; DisplayName: string };
type QboBillRow = { Id: string; SyncToken: string; DocNumber?: string };
type QboQueryResponse<K extends string, T> = { QueryResponse?: Partial<Record<K, T[]>> };
type QboFaultBody = { Fault?: { Error?: Array<{ Message?: string; code?: string }> } };

export type HttpQboClientOptions = {
  apiBase: string;
  getAccessToken: () => Promise<string>;
  onAuthFail: () => Promise<void>;
  fetchImpl?: FetchImpl;
};

export class HttpQboClient implements QboClient {
  private readonly apiBase: string;
  private readonly getAccessToken: () => Promise<string>;
  private readonly onAuthFail: () => Promise<void>;
  private readonly fetchImpl: FetchImpl;

  constructor(opts: HttpQboClientOptions) {
    this.apiBase = opts.apiBase.replace(/\/+$/, "");
    this.getAccessToken = opts.getAccessToken;
    this.onAuthFail = opts.onAuthFail;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private withParams(path: string, extra?: Record<string, string>): string {
    const params = new URLSearchParams({ minorversion: MINOR_VERSION, ...extra });
    return `${path}?${params.toString()}`;
  }

  // Performs one request; on a 401 calls onAuthFail() exactly once (which is expected to
  // refresh the stored token) and retries the request exactly once. Any other non-ok status
  // throws with Intuit's Fault message when present (never the raw response body, to avoid
  // accidentally logging anything token-shaped).
  private async request(path: string, init: RequestInit = {}): Promise<unknown> {
    const attempt = async (): Promise<Response> => {
      const accessToken = await this.getAccessToken();
      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      };
      return (await this.fetchImpl(`${this.apiBase}${path}`, { ...init, headers })) as Response;
    };

    let res = await attempt();
    if (res.status === 401) {
      await this.onAuthFail();
      res = await attempt();
    }
    if (!res.ok) {
      let message = `QBO request failed: ${res.status}`;
      try {
        const body = (await res.json()) as QboFaultBody;
        const err = body.Fault?.Error?.[0];
        if (err?.Message) message = `QBO request failed: ${res.status} ${err.Message}`;
      } catch {
        // Non-JSON or unparseable error body — keep the generic message.
      }
      throw new Error(message);
    }
    return res.json();
  }

  async queryAccounts(): Promise<QboAccount[]> {
    const query = "select * from Account";
    const path = this.withParams(`/query?query=${encodeURIComponent(query)}`);
    const data = (await this.request(path)) as QboQueryResponse<"Account", QboAccountRow>;
    const rows = data.QueryResponse?.Account ?? [];
    return rows.map((row) => ({ id: row.Id, acctNum: row.AcctNum, name: row.Name }));
  }

  async findVendor(nameOrEmail: string): Promise<QboVendor | null> {
    const escaped = nameOrEmail.replace(/'/g, "''");
    const query = `select * from Vendor where DisplayName = '${escaped}'`;
    const path = this.withParams(`/query?query=${encodeURIComponent(query)}`);
    const data = (await this.request(path)) as QboQueryResponse<"Vendor", QboVendorRow>;
    const row = data.QueryResponse?.Vendor?.[0];
    return row ? { id: row.Id, displayName: row.DisplayName } : null;
  }

  async createVendor(displayName: string, email?: string): Promise<QboVendor> {
    const path = this.withParams("/vendor");
    const body: Record<string, unknown> = { DisplayName: displayName };
    if (email) body.PrimaryEmailAddr = { Address: email };
    const data = (await this.request(path, { method: "POST", body: JSON.stringify(body) })) as { Vendor: QboVendorRow };
    return { id: data.Vendor.Id, displayName: data.Vendor.DisplayName };
  }

  async createBill(bill: QboBillInput, requestId: string): Promise<QboBill> {
    const path = this.withParams("/bill", { requestid: requestId });
    const data = (await this.request(path, { method: "POST", body: JSON.stringify(bill) })) as { Bill: QboBillRow };
    return { id: data.Bill.Id, syncToken: data.Bill.SyncToken, docNumber: data.Bill.DocNumber };
  }

  async deleteBill(id: string, syncToken: string): Promise<void> {
    const path = this.withParams("/bill", { operation: "delete" });
    await this.request(path, { method: "POST", body: JSON.stringify({ Id: id, SyncToken: syncToken }) });
  }
}

// --- Env / factory wiring -----------------------------------------------------------------

export type QboEnvironment = "sandbox" | "production";

function resolveEnvironment(): QboEnvironment {
  return process.env.QBO_ENVIRONMENT === "sandbox" ? "sandbox" : "production";
}

export function qboApiBase(realmId: string, environment: QboEnvironment = resolveEnvironment()): string {
  const host = environment === "sandbox" ? "sandbox-quickbooks.api.intuit.com" : "quickbooks.api.intuit.com";
  return `https://${host}/v3/company/${realmId}`;
}

// Intuit's authorize/token/revoke endpoints and scope are fixed (not configurable) — only the
// client id/secret come from env. Also used by the OAuth routes (Task 8).
export function qboOAuthConfig(): OAuthProviderConfig {
  const clientId = process.env.QBO_CLIENT_ID ?? "";
  const clientSecret = process.env.QBO_CLIENT_SECRET ?? "";
  if (!clientId || !clientSecret) {
    throw new Error("QBO_CLIENT_ID/QBO_CLIENT_SECRET are not set");
  }
  return {
    authorizeUrl: "https://appcenter.intuit.com/connect/oauth2",
    tokenUrl: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
    revokeUrl: "https://developer.api.intuit.com/v2/oauth2/tokens/revoke",
    clientId,
    clientSecret,
    scope: "com.intuit.quickbooks.accounting",
  };
}

// Wires an HttpQboClient to the single stored QuickBooks connection: getAccessToken reads the
// (possibly just-refreshed) stored access token; onAuthFail refreshes via the stored refresh
// token and persists the rotated tokens (Intuit rotates the refresh token on every use), or
// marks the connection expired if the refresh itself fails (e.g. refresh token revoked).
export async function qboClientForActiveConnection(fetchImpl: FetchImpl = fetch): Promise<HttpQboClient> {
  const connection = await getConnection("quickbooks");
  if (!connection) throw new Error("No active QuickBooks connection");
  const connectionId = connection.id;
  const apiBase = qboApiBase(connection.realmId);

  return new HttpQboClient({
    apiBase,
    fetchImpl,
    getAccessToken: async () => {
      const current = await getConnection("quickbooks");
      if (!current) throw new Error("No active QuickBooks connection");
      return current.accessToken;
    },
    onAuthFail: async () => {
      const current = await getConnection("quickbooks");
      if (!current) throw new Error("No active QuickBooks connection");
      try {
        const tokens = await oauthRefresh(qboOAuthConfig(), current.refreshToken, fetchImpl);
        await updateTokens(connectionId, tokens);
      } catch (err) {
        await markExpired(connectionId);
        throw err instanceof Error ? err : new Error("QuickBooks connection expired — reconnect required");
      }
    },
  });
}
