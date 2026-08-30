// SageXmlClient — the ONLY module that talks XML to the Sage Intacct gateway (Sage live
// connector, Task 2). Session handling (getAPISession -> sessionid + endpoint, reused for the
// lifetime of this client instance, i.e. one post/void batch) lives entirely here, invisible to
// the adapter — mirroring how HttpXeroClient hides token handling. Never log senderPassword /
// userPassword / sessionid; only field names / record ids.
import { getConnection } from "@/lib/integrations/connection-store";
import {
  buildEnvelope,
  parseResponse,
  escapeXml,
  xmlDateFields,
  SageApiError,
  type SageAuth,
} from "@/lib/integrations/sage/xml/envelope";
import {
  sageSenderCreds,
  type SageClient,
  type SageBillInput,
  type SageCompanyCreds,
} from "@/lib/integrations/sage/client";

const DEFAULT_GATEWAY_URL = "https://api.intacct.com/ia/xml/xmlgw.phtml";
type FetchImpl = typeof fetch;

// A monotonic-ish control id without Date.now()/Math.random() (both are fine in app runtime, but
// a simple counter keeps requests distinct within one client instance and is trivially testable).
function makeControlIdFactory(): () => string {
  let n = 0;
  return () => `ctl-${(n += 1)}`;
}

export type SageXmlClientOptions = {
  senderId: string;
  senderPassword: string;
  creds: SageCompanyCreds;
  fetchImpl?: FetchImpl;
};

export class SageXmlClient implements SageClient {
  private readonly senderId: string;
  private readonly senderPassword: string;
  private readonly creds: SageCompanyCreds;
  private readonly fetchImpl: FetchImpl;
  private readonly nextControlId = makeControlIdFactory();
  private session: { sessionid: string; endpoint: string } | null = null;

  constructor(opts: SageXmlClientOptions) {
    this.senderId = opts.senderId;
    this.senderPassword = opts.senderPassword;
    this.creds = opts.creds;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  // Mints (once) and caches a gateway session. Uses login auth for THIS request only; every
  // later request authenticates with the returned sessionid against the returned endpoint.
  private async ensureSession(): Promise<{ sessionid: string; endpoint: string }> {
    if (this.session) return this.session;
    const results = await this.send(
      DEFAULT_GATEWAY_URL,
      { login: { userId: this.creds.userId, companyId: this.creds.companyId, userPassword: this.creds.userPassword } },
      "<getAPISession/>",
    );
    const api = results[0]?.objects[0];
    const sessionid = api?.sessionid;
    const endpoint = api?.endpoint || DEFAULT_GATEWAY_URL;
    if (!sessionid) throw new SageApiError("Sage Intacct did not return a session id");
    this.session = { sessionid, endpoint };
    return this.session;
  }

  // POSTs one envelope and returns its parsed results (parseResponse throws SageApiError on any
  // fault). `auth` selects login vs sessionid; `url` is the gateway/endpoint to hit.
  private async send(url: string, auth: SageAuth, functionsXml: string) {
    const envelope = buildEnvelope({
      senderId: this.senderId,
      senderPassword: this.senderPassword,
      controlId: this.nextControlId(),
      auth,
      functionsXml,
    });
    const res = await this.fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/xml" },
      body: envelope,
    });
    if (!res.ok) {
      // Never echo the response body (could contain company data / fault detail we don't need).
      throw new SageApiError(`Sage Intacct HTTP ${res.status}`);
    }
    return parseResponse(await res.text());
  }

  private async sessionSend(functionsXml: string) {
    const { sessionid, endpoint } = await this.ensureSession();
    return this.send(endpoint, { sessionid }, functionsXml);
  }

  async createBill(input: SageBillInput): Promise<{ recordNo: string }> {
    const posting = xmlDateFields(input.postingDate);
    const created = xmlDateFields(input.createdDate);
    const lines = input.lines
      .map((l) => {
        const dept = l.departmentId ? `<departmentid>${escapeXml(l.departmentId)}</departmentid>` : "";
        const tax =
          l.taxAmount > 0
            ? `<taxentries><taxentry><detailid>${escapeXml(l.taxDetailId)}</detailid><trx_tax>${l.taxAmount.toFixed(2)}</trx_tax></taxentry></taxentries>`
            : `<taxentries><taxentry><detailid>${escapeXml(l.taxDetailId)}</detailid></taxentry></taxentries>`;
        const memo = l.memo ? `<memo>${escapeXml(l.memo)}</memo>` : "";
        return `<lineitem><glaccountno>${escapeXml(l.glAccountNo)}</glaccountno><amount>${l.amount.toFixed(2)}</amount>${memo}<locationid>${escapeXml(l.locationId)}</locationid>${dept}${tax}</lineitem>`;
      })
      .join("");

    const fn = `<function controlid="${escapeXml(this.nextControlId())}"><create_bill>` +
      `<vendorid>${escapeXml(input.vendorId)}</vendorid>` +
      `<datecreated><year>${created.year}</year><month>${created.month}</month><day>${created.day}</day></datecreated>` +
      `<dateposted><year>${posting.year}</year><month>${posting.month}</month><day>${posting.day}</day></dateposted>` +
      `<billno>${escapeXml(input.billNo)}</billno>` +
      `<externalid>${escapeXml(input.externalId)}</externalid>` +
      `<basecurr>${escapeXml(input.currency)}</basecurr>` +
      `<currency>${escapeXml(input.currency)}</currency>` +
      `<action>${input.action}</action>` +
      `<description>${escapeXml(input.description)}</description>` +
      `<billitems>${lines}</billitems>` +
      `</create_bill></function>`;

    const results = await this.sessionSend(fn);
    const recordNo = results[0]?.key;
    if (!recordNo) throw new SageApiError("Sage Intacct create_bill returned no record number");
    return { recordNo };
  }

  async reverseBill(recordNo: string, dateReversed: Date): Promise<void> {
    const d = xmlDateFields(dateReversed);
    const fn = `<function controlid="${escapeXml(this.nextControlId())}"><reverse_bill key="${escapeXml(recordNo)}"><datereversed><year>${d.year}</year><month>${d.month}</month><day>${d.day}</day></datereversed></reverse_bill></function>`;
    try {
      await this.sessionSend(fn);
    } catch (err) {
      // Idempotent void: swallow ONLY an already-reversed fault. Deliberately narrow — a
      // period-lock / permission / any other fault must still throw, or the caller would wrongly
      // believe the bill was reversed (mirrors the Xero voidInvoice narrow-matcher fix).
      const message = err instanceof Error ? err.message : "";
      if (/already\s+(?:been\s+)?reversed|reversal\s+already/i.test(message)) return;
      throw err;
    }
  }

  async findBillByExternalId(externalId: string): Promise<{ recordNo: string } | null> {
    const fn = `<function controlid="${escapeXml(this.nextControlId())}"><readByQuery><object>APBILL</object><fields>RECORDNO</fields><query>EXTERNALID = '${escapeXml(externalId.replace(/'/g, "''"))}'</query><pagesize>1</pagesize></readByQuery></function>`;
    const results = await this.sessionSend(fn);
    const row = results[0]?.objects[0];
    return row?.RECORDNO ? { recordNo: String(row.RECORDNO) } : null;
  }

  async findVendorId(vendorId: string): Promise<string | null> {
    const fn = `<function controlid="${escapeXml(this.nextControlId())}"><readByQuery><object>VENDOR</object><fields>VENDORID</fields><query>VENDORID = '${escapeXml(vendorId.replace(/'/g, "''"))}'</query><pagesize>1</pagesize></readByQuery></function>`;
    const results = await this.sessionSend(fn);
    const row = results[0]?.objects[0];
    return row?.VENDORID ? String(row.VENDORID) : null;
  }
}

// Connect-time credential probe: mint a session and discard it. Throws SageApiError on bad
// sender or company creds (that's what the connect route surfaces as a 4xx).
export async function probeSession(
  creds: SageCompanyCreds,
  fetchImpl: FetchImpl = fetch,
): Promise<void> {
  const { senderId, senderPassword } = sageSenderCreds();
  const client = new SageXmlClient({ senderId, senderPassword, creds, fetchImpl });
  // findVendorId triggers ensureSession(); any query is enough to prove the creds authenticate.
  // Use a harmless readByQuery that returns nothing rather than mutating anything.
  await client.findVendorId("__expensable_connection_probe__");
}

// Production wiring: the SageXmlClient bound to the single stored Sage connection. The company
// credentials live encrypted in the connection's accessToken column as JSON { userId,
// userPassword } (see connect.ts); realmId holds the companyId.
export async function sageClientForActiveConnection(fetchImpl: FetchImpl = fetch): Promise<SageXmlClient> {
  const connection = await getConnection("sage");
  if (!connection) throw new Error("No active Sage Intacct connection");
  let parsed: { userId?: string; userPassword?: string };
  try {
    parsed = JSON.parse(connection.accessToken) as { userId?: string; userPassword?: string };
  } catch {
    throw new Error("Sage Intacct connection credentials are corrupt — reconnect required");
  }
  if (!parsed.userId || !parsed.userPassword) {
    throw new Error("Sage Intacct connection is missing credentials — reconnect required");
  }
  const { senderId, senderPassword } = sageSenderCreds();
  return new SageXmlClient({
    senderId,
    senderPassword,
    creds: { companyId: connection.realmId, userId: parsed.userId, userPassword: parsed.userPassword },
    fetchImpl,
  });
}
