import { describe, it, expect, beforeEach, beforeAll, afterAll, vi } from "vitest";
import crypto from "node:crypto";
import { db } from "@/lib/db";
import { validateAndSaveSageConnection } from "@/lib/integrations/sage/connect";
import { getConnection } from "@/lib/integrations/connection-store";

const sessionOk = `<response><control><status>success</status></control><operation><authentication><status>success</status></authentication><result><status>success</status><controlid>f</controlid><data><api><sessionid>S</sessionid><endpoint>https://api.intacct.com/ia/xml/xmlgw.phtml</endpoint></api></data></result></operation></response>`;
const emptyQuery = `<response><control><status>success</status></control><operation><authentication><status>success</status></authentication><result><status>success</status><controlid>f</controlid><data listtype="vendor" count="0"></data></result></operation></response>`;
const authFail = `<response><control><status>success</status></control><operation><authentication><status>failure</status><errormessage><error><description2>Sign-in information is incorrect</description2></error></errormessage></authentication></operation></response>`;

function fetchWith(responses: string[]) {
  return vi.fn(async () => ({ ok: true, status: 200, text: async () => responses.shift() ?? "" })) as unknown as typeof fetch;
}

const origKey = process.env.APP_ENCRYPTION_KEY;

beforeAll(() => {
  process.env.APP_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
});

afterAll(async () => {
  // Leave no row behind — symmetry with tests/db/connection-store.test.ts.
  await db.accountingConnection.deleteMany({ where: { provider: "sage" } });
  process.env.APP_ENCRYPTION_KEY = origKey;
});

describe("validateAndSaveSageConnection", () => {
  beforeEach(async () => {
    await db.accountingConnection.deleteMany({ where: { provider: "sage" } });
    process.env.SAGE_SENDER_ID = "SENDER";
    process.env.SAGE_SENDER_PASSWORD = "SENDER_PW";
  });

  it("saves an encrypted connection on valid creds", async () => {
    const res = await validateAndSaveSageConnection({ companyId: "ACME", userId: "svc", userPassword: "pw" }, null, fetchWith([sessionOk, emptyQuery]));
    expect(res.companyId).toBe("ACME");
    const conn = await getConnection("sage");
    expect(conn?.realmId).toBe("ACME");
    const creds = JSON.parse(conn!.accessToken);
    expect(creds).toEqual({ userId: "svc", userPassword: "pw" });
    // Raw ciphertext row must not equal the plaintext.
    const row = await db.accountingConnection.findFirst({ where: { provider: "sage" } });
    expect(row!.accessToken).not.toContain("pw");
  });

  it("throws and saves nothing on bad creds", async () => {
    await expect(validateAndSaveSageConnection({ companyId: "ACME", userId: "svc", userPassword: "wrong" }, null, fetchWith([authFail]))).rejects.toThrow(/incorrect/i);
    expect(await getConnection("sage")).toBeNull();
  });
});
