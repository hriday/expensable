// XeroClient — the ONLY module in this codebase that talks to the Xero Accounting API
// (Xero live-connector, Task 3). Every later task (mapping, adapter) depends on this interface
// and never calls `fetch` directly against Xero — that keeps the Xero boundary mockable in
// every other test (no network in any test suite except this file's + its factory test).
//
// Endpoints/shapes pinned against Xero's current docs (context7 /xeroapi/xero-node, verified
// 2026-08-27):
//   - API base:  https://api.xero.com/api.xro/2.0  (every request except getConnections)
//   - Every request (except getConnections) sends `xero-tenant-id: <tenantId>` +
//     `Authorization: Bearer <token>` + `Accept: application/json`.
//   - getConnections: GET https://api.xero.com/connections (no api.xro/2.0 prefix, no tenant
//     header — this is the pre-tenant call) -> [{ tenantId, tenantName, tenantType }]
//   - queryAccounts:  GET /Accounts -> { Accounts: [{ Code, Name }] }
//   - findContact:    GET /Contacts?where=<url-encoded Name=="x" OR EmailAddress=="x">
//                      -> { Contacts: [{ ContactID }] }
//   - createContact:  POST /Contacts { Contacts: [{ Name, EmailAddress? }] }
//                      -> { Contacts: [{ ContactID }] }
//   - createInvoice:  POST /Invoices, header `Idempotency-Key: <key>`,
//                      body { Invoices: [invoice] } -> { Invoices: [{ InvoiceID }] }.
//     Xero gotcha: Xero can return HTTP 200 with a non-empty `ValidationErrors` array on the
//     created object (or a top-level `Elements[].ValidationErrors`) on a business-rule failure —
//     that is NOT a success and must be thrown, not returned.
//   - voidInvoice:    POST /Invoices/<id> body { Invoices: [{ InvoiceID: id, Status: "VOIDED" }] }.
//     A Xero fault indicating the invoice is already voided/deleted is treated as success (no
//     throw) — voiding is idempotent from the caller's point of view.
//
// Never log accessToken/xero-tenant-id values — only field names when auditing (same discipline
// as connection-store.ts / oauth.ts / the quickbooks client).
import type { OAuthProviderConfig } from "@/lib/integrations/oauth";
import { refresh as oauthRefresh } from "@/lib/integrations/oauth";
import { getConnection, updateTokens, markExpired } from "@/lib/integrations/connection-store";

export type XeroTenant = { tenantId: string; tenantName: string };
export type XeroAccount = { code: string; name: string };
export type XeroContact = { contactId: string };
export type XeroInvoice = { invoiceId: string };

// Structural type: the Invoice JSON body sent to Xero's create-invoice endpoint. Left loose
// here — the mapping task owns building this object's actual fields (Type, Contact, LineItems,
// Date, DueDate, Reference, Status, ...).
export type XeroInvoiceInput = Record<string, unknown>;

export interface XeroClient {
  getConnections(): Promise<XeroTenant[]>;
  queryAccounts(): Promise<XeroAccount[]>;
  findContact(nameOrEmail: string): Promise<XeroContact | null>;
  createContact(name: string, email?: string): Promise<XeroContact>;
  createInvoice(invoice: XeroInvoiceInput, idempotencyKey: string): Promise<XeroInvoice>;
  voidInvoice(invoiceId: string): Promise<void>;
  refreshIfNeeded(): Promise<void>;
}

const API_BASE = "https://api.xero.com/api.xro/2.0";
const CONNECTIONS_URL = "https://api.xero.com/connections";

type FetchImpl = typeof fetch;

type XeroConnectionRow = { tenantId: string; tenantName: string; tenantType?: string };
type XeroAccountRow = { Code: string; Name: string };
type XeroContactRow = { ContactID: string };
type XeroValidationError = { Message?: string };
type XeroInvoiceRow = { InvoiceID?: string; ValidationErrors?: XeroValidationError[] };
type XeroFaultBody = {
  Message?: string;
  Elements?: Array<{ ValidationErrors?: XeroValidationError[] }>;
};

export type HttpXeroClientOptions = {
  tenantId: string;
  getAccessToken: () => Promise<string>;
  onAuthFail: () => Promise<void>;
  fetchImpl?: FetchImpl;
};

export class HttpXeroClient implements XeroClient {
  private readonly tenantId: string;
  private readonly getAccessToken: () => Promise<string>;
  private readonly onAuthFail: () => Promise<void>;
  private readonly fetchImpl: FetchImpl;

  constructor(opts: HttpXeroClientOptions) {
    this.tenantId = opts.tenantId;
    this.getAccessToken = opts.getAccessToken;
    this.onAuthFail = opts.onAuthFail;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  // Performs one request; on a 401 calls onAuthFail() exactly once (expected to refresh the
  // stored token) and retries the request exactly once. Any other non-ok status throws with
  // Xero's fault Message when present (never the raw response body, to avoid accidentally
  // logging anything token- or tenant-shaped). `includeTenantHeader` is false only for the
  // pre-tenant getConnections() call.
  private async request(
    url: string,
    init: RequestInit = {},
    includeTenantHeader = true,
  ): Promise<unknown> {
    const attempt = async (): Promise<Response> => {
      const accessToken = await this.getAccessToken();
      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
        ...(includeTenantHeader ? { "xero-tenant-id": this.tenantId } : {}),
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
    if (!res.ok) {
      let message = `Xero request failed: ${res.status}`;
      try {
        const body = (await res.json()) as XeroFaultBody;
        const elementMessage = body.Elements?.flatMap((e) => e.ValidationErrors ?? [])
          .map((e) => e.Message)
          .filter(Boolean)
          .join("; ");
        const faultMessage = elementMessage || body.Message;
        if (faultMessage) message = `Xero request failed: ${res.status} ${faultMessage}`;
      } catch {
        // Non-JSON or unparseable error body — keep the generic message.
      }
      throw new Error(message);
    }
    return res.json();
  }

  async getConnections(): Promise<XeroTenant[]> {
    const data = (await this.request(CONNECTIONS_URL, {}, false)) as XeroConnectionRow[];
    return (data ?? []).map((row) => ({ tenantId: row.tenantId, tenantName: row.tenantName }));
  }

  async queryAccounts(): Promise<XeroAccount[]> {
    const data = (await this.request(`${API_BASE}/Accounts`)) as { Accounts?: XeroAccountRow[] };
    const rows = data.Accounts ?? [];
    return rows.map((row) => ({ code: row.Code, name: row.Name }));
  }

  async findContact(nameOrEmail: string): Promise<XeroContact | null> {
    const escaped = nameOrEmail.replace(/"/g, '\\"');
    const where = `Name=="${escaped}" OR EmailAddress=="${escaped}"`;
    const url = `${API_BASE}/Contacts?where=${encodeURIComponent(where)}`;
    const data = (await this.request(url)) as { Contacts?: XeroContactRow[] };
    const row = data.Contacts?.[0];
    return row ? { contactId: row.ContactID } : null;
  }

  async createContact(name: string, email?: string): Promise<XeroContact> {
    const body: Record<string, unknown> = { Name: name };
    if (email) body.EmailAddress = email;
    const data = (await this.request(`${API_BASE}/Contacts`, {
      method: "POST",
      body: JSON.stringify({ Contacts: [body] }),
    })) as { Contacts: XeroContactRow[] };
    return { contactId: data.Contacts[0].ContactID };
  }

  async createInvoice(invoice: XeroInvoiceInput, idempotencyKey: string): Promise<XeroInvoice> {
    const data = (await this.request(`${API_BASE}/Invoices`, {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ Invoices: [invoice] }),
    })) as { Invoices: XeroInvoiceRow[]; Elements?: Array<{ ValidationErrors?: XeroValidationError[] }> };

    // Xero's 200-with-ValidationErrors gotcha can surface on either shape: per-created-object
    // (Invoices[0].ValidationErrors, e.g. the default single-invoice-body response) or a
    // top-level Elements[].ValidationErrors (the summarizeErrors=false multi-element shape).
    // Either non-empty array is a business-rule failure, not a success.
    const created = data.Invoices?.[0];
    const elementErrors = data.Elements?.flatMap((e) => e.ValidationErrors ?? []) ?? [];
    const validationErrors = [...(created?.ValidationErrors ?? []), ...elementErrors];
    if (validationErrors.length > 0) {
      const messages = validationErrors.map((e) => e.Message).filter(Boolean).join("; ");
      throw new Error(`Xero invoice validation failed: ${messages}`);
    }
    if (!created?.InvoiceID) {
      throw new Error("Xero invoice create failed: no InvoiceID returned");
    }
    return { invoiceId: created.InvoiceID };
  }

  async voidInvoice(invoiceId: string): Promise<void> {
    try {
      await this.request(`${API_BASE}/Invoices/${invoiceId}`, {
        method: "POST",
        body: JSON.stringify({ Invoices: [{ InvoiceID: invoiceId, Status: "VOIDED" }] }),
      });
    } catch (err) {
      // Xero returns a fault when the invoice is already voided/deleted — treat ONLY that
      // specific condition as success (voiding is idempotent from the caller's point of view).
      // Deliberately narrow: "already voided"/"already deleted" only — a bare "locked" (e.g.
      // "The organisation is locked for the current period") is an unrelated fault and must
      // still throw, or the caller would wrongly believe the invoice was voided.
      const message = err instanceof Error ? err.message : "";
      if (/already\s+(?:voided|deleted)/i.test(message)) return;
      throw err;
    }
  }

  // Xero access tokens are short-lived (30 min); the connector always re-checks the stored
  // connection before each request via getAccessToken(), so there is no separate proactive
  // refresh path needed here — refreshIfNeeded() is a no-op hook kept for interface parity /
  // future callers that want an explicit pre-flight refresh.
  async refreshIfNeeded(): Promise<void> {
    await this.getAccessToken();
  }
}

// --- Env / factory wiring -----------------------------------------------------------------

// Xero's authorize/token/revoke endpoints are fixed (not configurable) — only the client
// id/secret come from env. Also used by the OAuth routes.
export function xeroOAuthConfig(): OAuthProviderConfig {
  const clientId = process.env.XERO_CLIENT_ID ?? "";
  const clientSecret = process.env.XERO_CLIENT_SECRET ?? "";
  if (!clientId || !clientSecret) {
    throw new Error("XERO_CLIENT_ID/XERO_CLIENT_SECRET are not set");
  }
  return {
    authorizeUrl: "https://login.xero.com/identity/connect/authorize",
    tokenUrl: "https://identity.xero.com/connect/token",
    revokeUrl: "https://identity.xero.com/connect/revocation",
    clientId,
    clientSecret,
    scope: "openid profile email accounting.transactions accounting.contacts accounting.settings offline_access",
  };
}

// Wires an HttpXeroClient to the single stored Xero connection: tenantId comes from the
// connection's realmId (Xero calls this the tenant id; connection-store's schema is shared
// with QuickBooks so it's stored under the generic `realmId` column). getAccessToken reads the
// (possibly just-refreshed) stored access token; onAuthFail refreshes via the stored refresh
// token and persists the rotated tokens (Xero rotates the refresh token on every use), or marks
// the connection expired if the refresh itself fails (e.g. refresh token revoked).
export async function xeroClientForActiveConnection(fetchImpl: FetchImpl = fetch): Promise<HttpXeroClient> {
  const connection = await getConnection("xero");
  if (!connection) throw new Error("No active Xero connection");
  const connectionId = connection.id;

  return new HttpXeroClient({
    tenantId: connection.realmId,
    fetchImpl,
    getAccessToken: async () => {
      const current = await getConnection("xero");
      if (!current) throw new Error("No active Xero connection");
      return current.accessToken;
    },
    onAuthFail: async () => {
      const current = await getConnection("xero");
      if (!current) throw new Error("No active Xero connection");
      try {
        const tokens = await oauthRefresh(xeroOAuthConfig(), current.refreshToken, fetchImpl);
        await updateTokens(connectionId, tokens);
      } catch (err) {
        await markExpired(connectionId);
        throw err instanceof Error ? err : new Error("Xero connection expired — reconnect required");
      }
    },
  });
}
