import { describe, it, expect, vi } from "vitest";
import { SageXmlClient } from "@/lib/integrations/sage/xml/gateway";

// A fake fetch that returns queued XML responses in order and records the request bodies.
function fakeFetch(responses: string[]) {
  const bodies: string[] = [];
  const impl = vi.fn(async (_url: string, init?: RequestInit) => {
    bodies.push(String(init?.body ?? ""));
    const body = responses.shift() ?? "";
    return { ok: true, status: 200, text: async () => body } as unknown as Response;
  });
  return { impl: impl as unknown as typeof fetch, bodies };
}

const sessionResponse = `<response>
  <control><status>success</status></control>
  <operation>
    <authentication><status>success</status></authentication>
    <result><status>success</status><controlid>f</controlid>
      <data><api><sessionid>SESS123</sessionid><endpoint>https://api.intacct.com/ia/xml/xmlgw.phtml</endpoint></api></data>
    </result>
  </operation>
</response>`;

const createResponse = `<response>
  <control><status>success</status></control>
  <operation>
    <authentication><status>success</status></authentication>
    <result><status>success</status><controlid>f</controlid><key>555</key></result>
  </operation>
</response>`;

describe("SageXmlClient", () => {
  it("mints a session then creates a bill, and never logs credentials", async () => {
    const logs: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((...a) => logs.push(a.join(" ")));
    const warn = vi.spyOn(console, "warn").mockImplementation((...a) => logs.push(a.join(" ")));
    const { impl, bodies } = fakeFetch([sessionResponse, createResponse]);

    const client = new SageXmlClient({
      senderId: "SENDER",
      senderPassword: "SENDER_PW",
      creds: { companyId: "CO", userId: "svc", userPassword: "SECRETPW" },
      fetchImpl: impl,
    });

    const res = await client.createBill({
      vendorId: "Jane Doe",
      billNo: "20260827-000-EXP",
      externalId: "abc123",
      postingDate: new Date("2026-08-27T00:00:00Z"),
      createdDate: new Date("2026-08-27T00:00:00Z"),
      description: "August expenses",
      currency: "EUR",
      action: "Submit",
      lines: [
        { glAccountNo: "6000", amount: 42.5, memo: "Lunch", locationId: "CA", departmentId: "ENG", taxDetailId: "GST", taxAmount: 2.13 },
      ],
    });

    expect(res.recordNo).toBe("555");
    expect(bodies[1]).toContain("<basecurr>EUR</basecurr>");
    expect(bodies[1]).toContain("<currency>EUR</currency>");
    // First request mints a session with login creds; the second (createBill) reuses sessionid.
    expect(bodies[0]).toContain("<getAPISession/>");
    expect(bodies[0]).toContain("<companyid>CO</companyid>");
    expect(bodies[1]).toContain("<sessionid>SESS123</sessionid>");
    expect(bodies[1]).toContain("<create_bill>");
    expect(bodies[1]).toContain("<externalid>abc123</externalid>");
    // No credential/session value ever printed.
    const joined = logs.join("\n");
    expect(joined).not.toContain("SECRETPW");
    expect(joined).not.toContain("SESS123");
    expect(joined).not.toContain("SENDER_PW");
    spy.mockRestore();
    warn.mockRestore();
  });

  it("swallows an already-reversed fault on reverseBill but rethrows a period-lock fault", async () => {
    const alreadyReversed = `<response><control><status>success</status></control>
      <operation><authentication><status>success</status></authentication>
      <result><status>failure</status><controlid>f</controlid>
        <errormessage><error><description2>This bill has already been reversed</description2></error></errormessage>
      </result></operation></response>`;
    const periodLock = `<response><control><status>success</status></control>
      <operation><authentication><status>success</status></authentication>
      <result><status>failure</status><controlid>f</controlid>
        <errormessage><error><description2>The accounting period is locked</description2></error></errormessage>
      </result></operation></response>`;

    const c1 = new SageXmlClient({ senderId: "S", senderPassword: "P", creds: { companyId: "CO", userId: "u", userPassword: "p" }, fetchImpl: fakeFetch([sessionResponse, alreadyReversed]).impl });
    await expect(c1.reverseBill("555", new Date("2026-08-27T00:00:00Z"))).resolves.toBeUndefined();

    const c2 = new SageXmlClient({ senderId: "S", senderPassword: "P", creds: { companyId: "CO", userId: "u", userPassword: "p" }, fetchImpl: fakeFetch([sessionResponse, periodLock]).impl });
    await expect(c2.reverseBill("555", new Date("2026-08-27T00:00:00Z"))).rejects.toThrow(/period is locked/);
  });

  it("escapes a literal single quote in a query value by doubling it (Intacct SQL-style), not with a backslash", async () => {
    const emptyQueryResponse = `<response>
      <control><status>success</status></control>
      <operation>
        <authentication><status>success</status></authentication>
        <result><status>success</status><controlid>f</controlid>
          <data listtype="objects" count="0"></data>
        </result>
      </operation>
    </response>`;

    const { impl, bodies } = fakeFetch([sessionResponse, emptyQueryResponse]);
    const client = new SageXmlClient({
      senderId: "S",
      senderPassword: "P",
      creds: { companyId: "CO", userId: "u", userPassword: "p" },
      fetchImpl: impl,
    });

    const result = await client.findVendorId("O'Brien");

    expect(result).toBeNull();
    // bodies[0] mints the session; bodies[1] is the readByQuery request.
    expect(bodies[1]).toContain("O&apos;&apos;Brien");
    expect(bodies[1]).not.toMatch(/\\'/);
  });
});
