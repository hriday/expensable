// NetSuiteClient — the ONLY module that talks REST to NetSuite (NetSuite live connector).
// The adapter/mapping depend on the NetSuiteClient interface, never on fetch. NetSuite REST
// URLs are account-specific; the account id's underscores lowercase to hyphens for the host.
// Idempotency is native: vendor bills are written with PUT .../vendorBill/eid:<externalId>
// (upsert by external id). Never log accessToken / clientSecret.
import type { OAuthProviderConfig } from "@/lib/integrations/oauth";
import { refresh as oauthRefresh } from "@/lib/integrations/oauth";
import { getConnection, updateTokens, markExpired } from "@/lib/integrations/connection-store";

export function accountHost(accountId: string): string {
  return accountId.toLowerCase().replace(/_/g, "-");
}

export function netsuiteOAuthConfig(): OAuthProviderConfig {
  const accountId = process.env.NETSUITE_ACCOUNT_ID ?? "";
  const clientId = process.env.NETSUITE_CLIENT_ID ?? "";
  const clientSecret = process.env.NETSUITE_CLIENT_SECRET ?? "";
  if (!accountId || !clientId || !clientSecret) {
    throw new Error("NETSUITE_ACCOUNT_ID/NETSUITE_CLIENT_ID/NETSUITE_CLIENT_SECRET are not set");
  }
  const host = accountHost(accountId);
  return {
    authorizeUrl: `https://${host}.app.netsuite.com/app/login/oauth2/authorize.nl`,
    tokenUrl: `https://${host}.suitetalk.api.netsuite.com/services/rest/auth/oauth2/v1/token`,
    clientId,
    clientSecret,
    scope: "rest_webservices",
  };
}

export type NsVendorBillInput = Record<string, unknown>;
export type NsVendorBillRef = { id: string };

export interface NetSuiteClient {
  queryAccounts(): Promise<{ code: string }[]>;
  findVendorId(nameOrEmail: string): Promise<string | null>;
  upsertVendorBill(externalId: string, bill: NsVendorBillInput): Promise<NsVendorBillRef>;
  deleteVendorBill(id: string): Promise<void>;
  refreshIfNeeded(): Promise<void>;
}

type FetchImpl = typeof fetch;

export type HttpNetSuiteClientOptions = {
  accountId: string;
  getAccessToken: () => Promise<string>;
  onAuthFail: () => Promise<void>;
  fetchImpl?: FetchImpl;
};

export class HttpNetSuiteClient implements NetSuiteClient {
  private readonly base: string;
  private readonly getAccessToken: () => Promise<string>;
  private readonly onAuthFail: () => Promise<void>;
  private readonly fetchImpl: FetchImpl;

  constructor(opts: HttpNetSuiteClientOptions) {
    this.base = `https://${accountHost(opts.accountId)}.suitetalk.api.netsuite.com/services/rest/record/v1`;
    this.getAccessToken = opts.getAccessToken;
    this.onAuthFail = opts.onAuthFail;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  // Performs one request; on a 401 calls onAuthFail() once (refresh) and retries once. A non-ok
  // status (other than 204) throws with only the status — never the response body, to avoid
  // logging anything account- or token-shaped.
  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    const attempt = async (): Promise<Response> => {
      const token = await this.getAccessToken();
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...((init.headers as Record<string, string>) ?? {}),
      };
      return (await this.fetchImpl(url, { ...init, headers })) as Response;
    };
    let res = await attempt();
    if (res.status === 401) {
      await this.onAuthFail();
      res = await attempt();
    }
    if (!res.ok && res.status !== 204) {
      throw new Error(`NetSuite request failed: ${res.status}`);
    }
    return res;
  }

  async queryAccounts(): Promise<{ code: string }[]> {
    // v1 validates glCode against the chart's internal ids (glCode maps to the account internal
    // id). The record-list endpoint returns { items: [{ id }] }.
    const res = await this.request(`${this.base}/account?limit=1000`);
    const data = (await res.json()) as { items?: { id: string }[] };
    return (data.items ?? []).map((a) => ({ code: String(a.id) }));
  }

  async findVendorId(nameOrEmail: string): Promise<string | null> {
    const q = encodeURIComponent(`entityId IS "${nameOrEmail.replace(/"/g, '\\"')}"`);
    const res = await this.request(`${this.base}/vendor?q=${q}&limit=1`);
    const data = (await res.json()) as { items?: { id: string }[] };
    const row = data.items?.[0];
    return row ? String(row.id) : null;
  }

  async upsertVendorBill(externalId: string, bill: NsVendorBillInput): Promise<NsVendorBillRef> {
    const res = await this.request(`${this.base}/vendorBill/eid:${encodeURIComponent(externalId)}`, {
      method: "PUT",
      body: JSON.stringify(bill),
    });
    // NetSuite returns the created/updated record id in the body or the Location header.
    const data = (await res.json().catch(() => ({}))) as { id?: string };
    if (data.id) return { id: String(data.id) };
    const location = res.headers.get("Location") ?? "";
    const m = location.match(/\/vendorBill\/(\d+)/);
    if (m) return { id: m[1] };
    throw new Error("NetSuite upsert returned no vendor bill id");
  }

  async deleteVendorBill(id: string): Promise<void> {
    await this.request(`${this.base}/vendorBill/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async refreshIfNeeded(): Promise<void> {
    await this.getAccessToken();
  }
}

// Production wiring: the HttpNetSuiteClient bound to the single stored NetSuite connection. The
// account id lives in the connection's realmId column; access-token refresh rotates the stored
// tokens (NetSuite rotates the refresh token), or marks the connection expired if refresh fails.
export async function netsuiteClientForActiveConnection(fetchImpl: FetchImpl = fetch): Promise<HttpNetSuiteClient> {
  const connection = await getConnection("netsuite");
  if (!connection) throw new Error("No active NetSuite connection");
  const connectionId = connection.id;
  return new HttpNetSuiteClient({
    accountId: connection.realmId,
    fetchImpl,
    getAccessToken: async () => {
      const current = await getConnection("netsuite");
      if (!current) throw new Error("No active NetSuite connection");
      return current.accessToken;
    },
    onAuthFail: async () => {
      const current = await getConnection("netsuite");
      if (!current) throw new Error("No active NetSuite connection");
      try {
        const tokens = await oauthRefresh(netsuiteOAuthConfig(), current.refreshToken, fetchImpl);
        await updateTokens(connectionId, tokens);
      } catch (err) {
        await markExpired(connectionId);
        throw err instanceof Error ? err : new Error("NetSuite connection expired — reconnect required");
      }
    },
  });
}
