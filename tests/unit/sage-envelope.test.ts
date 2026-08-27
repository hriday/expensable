import { describe, it, expect } from "vitest";
import {
  escapeXml,
  xmlDateFields,
  buildEnvelope,
  parseResponse,
  SageApiError,
} from "@/lib/integrations/sage/xml/envelope";

describe("escapeXml", () => {
  it("escapes the five XML entities", () => {
    expect(escapeXml(`a & b < c > d " e ' f`)).toBe(
      "a &amp; b &lt; c &gt; d &quot; e &apos; f",
    );
  });
});

describe("xmlDateFields", () => {
  it("zero-pads month and day from the UTC date", () => {
    expect(xmlDateFields(new Date("2026-03-07T00:00:00Z"))).toEqual({
      year: "2026",
      month: "03",
      day: "07",
    });
  });
});

describe("buildEnvelope", () => {
  it("wraps sender creds, login auth, and the function content; escapes creds", () => {
    const xml = buildEnvelope({
      senderId: "sender&1",
      senderPassword: "pw<2",
      controlId: "c1",
      auth: { login: { userId: "u1", companyId: "co1", userPassword: "up1" } },
      functionsXml: "<getAPISession/>",
    });
    expect(xml).toContain("<senderid>sender&amp;1</senderid>");
    expect(xml).toContain("<password>pw&lt;2</password>");
    expect(xml).toContain("<userid>u1</userid>");
    expect(xml).toContain("<companyid>co1</companyid>");
    expect(xml).toContain("<getAPISession/>");
    expect(xml).toContain("<controlid>c1</controlid>");
  });

  it("uses sessionid auth when given a session", () => {
    const xml = buildEnvelope({
      senderId: "s",
      senderPassword: "p",
      controlId: "c1",
      auth: { sessionid: "SESS" },
      functionsXml: "<readByQuery/>",
    });
    expect(xml).toContain("<sessionid>SESS</sessionid>");
    expect(xml).not.toContain("<login>");
  });
});

describe("parseResponse", () => {
  const ok = (resultInner: string) => `<?xml version="1.0"?>
    <response>
      <control><status>success</status></control>
      <operation>
        <authentication><status>success</status></authentication>
        <result>
          <status>success</status>
          <controlid>f1</controlid>
          ${resultInner}
        </result>
      </operation>
    </response>`;

  it("returns the created key on a create result", () => {
    const results = parseResponse(ok("<key>1234</key>"));
    expect(results).toHaveLength(1);
    expect(results[0].controlId).toBe("f1");
    expect(results[0].key).toBe("1234");
  });

  it("returns queried objects", () => {
    const xml = ok(
      `<data listtype="apbill" count="1"><apbill><RECORDNO>77</RECORDNO></apbill></data>`,
    );
    const results = parseResponse(xml);
    expect(results[0].objects).toEqual([{ RECORDNO: "77" }]);
  });

  it("throws SageApiError with the description2 on a result failure", () => {
    const xml = `<response>
      <control><status>success</status></control>
      <operation>
        <authentication><status>success</status></authentication>
        <result>
          <status>failure</status>
          <controlid>f1</controlid>
          <errormessage><error>
            <errorno>BL03</errorno>
            <description></description>
            <description2>Vendor 'Nobody' does not exist</description2>
          </error></errormessage>
        </result>
      </operation>
    </response>`;
    expect(() => parseResponse(xml)).toThrow(SageApiError);
    expect(() => parseResponse(xml)).toThrow(/Vendor 'Nobody' does not exist/);
  });

  it("throws on an authentication failure (bad company/user/password)", () => {
    const xml = `<response>
      <control><status>success</status></control>
      <operation>
        <authentication>
          <status>failure</status>
          <errormessage><error><description2>Sign-in information is incorrect</description2></error></errormessage>
        </authentication>
      </operation>
    </response>`;
    expect(() => parseResponse(xml)).toThrow(/Sign-in information is incorrect/);
  });

  it("throws on a top-level control failure (bad sender creds)", () => {
    const xml = `<response>
      <control>
        <status>failure</status>
        <errormessage><error><description2>Incorrect Web Services Authorization</description2></error></errormessage>
      </control>
    </response>`;
    expect(() => parseResponse(xml)).toThrow(/Incorrect Web Services Authorization/);
  });
});
