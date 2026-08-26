import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { PrismaClient, Role } from "@prisma/client";

vi.mock("@/auth", () => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("@/lib/integrations/oauth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/integrations/oauth")>("@/lib/integrations/oauth");
  return { ...actual, exchangeCode: vi.fn(), revoke: vi.fn() };
});

import { auth } from "@/auth";
import { signState } from "@/lib/integrations/oauth";
import * as oauth from "@/lib/integrations/oauth";
import { getConnection, disconnect as disconnectStore } from "@/lib/integrations/connection-store";
import { GET as connectGet } from "@/app/api/finance/integrations/quickbooks/connect/route";
import { GET as callbackGet } from "@/app/api/finance/integrations/quickbooks/callback/route";
import { POST as disconnectPost } from "@/app/api/finance/integrations/quickbooks/disconnect/route";

const mockedAuth = vi.mocked(auth);
const mockedExchangeCode = vi.mocked(oauth.exchangeCode);
const mockedRevoke = vi.mocked(oauth.revoke);
const db = new PrismaClient();

const origEncryptionKey = process.env.APP_ENCRYPTION_KEY;
const origAppUrl = process.env.APP_URL;
const origQboClientId = process.env.QBO_CLIENT_ID;
const origQboClientSecret = process.env.QBO_CLIENT_SECRET;

beforeAll(() => {
  process.env.APP_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
  process.env.APP_URL = "http://localhost:3000";
  process.env.QBO_CLIENT_ID = "test-client-id";
  process.env.QBO_CLIENT_SECRET = "test-client-secret";
});

afterAll(async () => {
  process.env.APP_ENCRYPTION_KEY = origEncryptionKey;
  process.env.APP_URL = origAppUrl;
  process.env.QBO_CLIENT_ID = origQboClientId;
  process.env.QBO_CLIENT_SECRET = origQboClientSecret;
  await disconnectStore("quickbooks");
  await db.$disconnect();
});

beforeEach(async () => {
  await disconnectStore("quickbooks");
  mockedExchangeCode.mockReset();
  mockedRevoke.mockReset();
});

async function mkUser(tag: string, role: Role = Role.FINANCE) {
  return db.user.create({
    data: { email: `${tag}-${Date.now()}-${Math.random()}@qbo-oauth-rt.test`, displayName: tag, role },
  });
}
function asUser(u: { id: string; role: Role }) {
  mockedAuth.mockResolvedValue({ user: { id: u.id, role: u.role } } as never);
}
function getReq(url: string, headers?: Record<string, string>, cookie?: string) {
  const h = new Headers(headers);
  if (cookie) h.set("cookie", cookie);
  return new NextRequest(`http://localhost:3000${url}`, { headers: h });
}
function postReq(url: string, headers?: Record<string, string>) {
  return new NextRequest(`http://localhost:3000${url}`, {
    method: "POST",
    headers: { Origin: "http://localhost:3000", ...headers },
  });
}

function stateCookieHeader(res: Response): string | null {
  // In the Node/undici fetch impl NextResponse targets, multiple Set-Cookie headers collapse
  // into one comma-joined string on .get(); getSetCookie() (Node 18.14+) keeps them distinct.
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const all = headers.getSetCookie ? headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
  const match = all.find((c) => c.startsWith("qbo_oauth_state="));
  if (!match) return null;
  return match.split(";")[0].split("=")[1];
}

const tokenResponse = {
  accessToken: "AT-live",
  refreshToken: "RT-live",
  accessExpiresAt: new Date(Date.now() + 3600e3),
};

describe("GET /api/finance/integrations/quickbooks/connect", () => {
  it("403s for an EMPLOYEE", async () => {
    const emp = await mkUser("connect-emp", Role.EMPLOYEE);
    asUser(emp);
    const res = await connectGet();
    expect(res.status).toBe(403);
  });

  it("302s to the Intuit authorize URL with a state param, and sets the state cookie, for FINANCE", async () => {
    const fin = await mkUser("connect-fin");
    asUser(fin);
    const res = await connectGet();
    expect(res.status).toBe(302);
    const location = res.headers.get("location")!;
    expect(location).toMatch(/^https:\/\/appcenter\.intuit\.com\/connect\/oauth2\?/);
    const locUrl = new URL(location);
    const state = locUrl.searchParams.get("state");
    expect(state).toBeTruthy();
    expect(locUrl.searchParams.get("redirect_uri")).toBe(
      "http://localhost:3000/api/finance/integrations/quickbooks/callback",
    );

    const cookieState = stateCookieHeader(res);
    expect(cookieState).toBe(state);
  });
});

describe("GET /api/finance/integrations/quickbooks/callback", () => {
  it("403s and saves nothing when state is absent", async () => {
    const fin = await mkUser("cb-absent");
    asUser(fin);
    const res = await callbackGet(getReq("/api/finance/integrations/quickbooks/callback?code=abc&realmId=R1"));
    expect(res.status).toBe(403);
    expect(await getConnection("quickbooks")).toBeNull();
    expect(mockedExchangeCode).not.toHaveBeenCalled();
  });

  it("403s and saves nothing when state doesn't match the cookie", async () => {
    const fin = await mkUser("cb-mismatch");
    asUser(fin);
    const state = signState();
    const otherState = signState();
    const req = getReq(
      `/api/finance/integrations/quickbooks/callback?code=abc&realmId=R1&state=${encodeURIComponent(state)}`,
      undefined,
      `qbo_oauth_state=${otherState}`,
    );
    const res = await callbackGet(req);
    expect(res.status).toBe(403);
    expect(await getConnection("quickbooks")).toBeNull();
    expect(mockedExchangeCode).not.toHaveBeenCalled();
  });

  it("403s and saves nothing when state is tampered (fails verifyState)", async () => {
    const fin = await mkUser("cb-tampered");
    asUser(fin);
    const tampered = "nonce.not-a-real-signature";
    const req = getReq(
      `/api/finance/integrations/quickbooks/callback?code=abc&realmId=R1&state=${encodeURIComponent(tampered)}`,
      undefined,
      `qbo_oauth_state=${tampered}`,
    );
    const res = await callbackGet(req);
    expect(res.status).toBe(403);
    expect(await getConnection("quickbooks")).toBeNull();
    expect(mockedExchangeCode).not.toHaveBeenCalled();
  });

  it("exchanges code, saves the connection with the realmId from the query, and redirects on a valid state", async () => {
    const fin = await mkUser("cb-ok");
    asUser(fin);
    mockedExchangeCode.mockResolvedValue(tokenResponse);
    const state = signState();
    const req = getReq(
      `/api/finance/integrations/quickbooks/callback?code=good-code&realmId=R-42&state=${encodeURIComponent(state)}`,
      undefined,
      `qbo_oauth_state=${state}`,
    );
    const res = await callbackGet(req);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/finance/export");
    expect(mockedExchangeCode).toHaveBeenCalledTimes(1);

    const conn = await getConnection("quickbooks");
    expect(conn).not.toBeNull();
    expect(conn!.realmId).toBe("R-42");
    expect(conn!.accessToken).toBe("AT-live");
  });

  it("403s for an EMPLOYEE even with a valid state", async () => {
    const emp = await mkUser("cb-emp", Role.EMPLOYEE);
    asUser(emp);
    const state = signState();
    const req = getReq(
      `/api/finance/integrations/quickbooks/callback?code=abc&realmId=R1&state=${encodeURIComponent(state)}`,
      undefined,
      `qbo_oauth_state=${state}`,
    );
    const res = await callbackGet(req);
    expect(res.status).toBe(403);
    expect(await getConnection("quickbooks")).toBeNull();
  });
});

describe("POST /api/finance/integrations/quickbooks/disconnect", () => {
  it("403s for an EMPLOYEE", async () => {
    const emp = await mkUser("dc-emp", Role.EMPLOYEE);
    asUser(emp);
    const res = await disconnectPost(postReq("/api/finance/integrations/quickbooks/disconnect"));
    expect(res.status).toBe(403);
  });

  it("403s a bad origin even for FINANCE", async () => {
    const fin = await mkUser("dc-badorigin");
    asUser(fin);
    const req = new NextRequest("http://localhost:3000/api/finance/integrations/quickbooks/disconnect", {
      method: "POST",
      headers: { Origin: "http://evil.example.com" },
    });
    const res = await disconnectPost(req);
    expect(res.status).toBe(403);
  });

  it("removes the connection for FINANCE (revoke best-effort)", async () => {
    const fin = await mkUser("dc-ok");
    asUser(fin);
    mockedExchangeCode.mockResolvedValue(tokenResponse);
    const state = signState();
    await callbackGet(
      getReq(
        `/api/finance/integrations/quickbooks/callback?code=good-code&realmId=R-99&state=${encodeURIComponent(state)}`,
        undefined,
        `qbo_oauth_state=${state}`,
      ),
    );
    expect(await getConnection("quickbooks")).not.toBeNull();

    mockedRevoke.mockResolvedValue(undefined);
    const res = await disconnectPost(postReq("/api/finance/integrations/quickbooks/disconnect"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({ ok: true });
    expect(mockedRevoke).toHaveBeenCalledTimes(1);
    expect(await getConnection("quickbooks")).toBeNull();
  });

  it("still disconnects locally even if revoke() throws", async () => {
    const fin = await mkUser("dc-revoke-fails");
    asUser(fin);
    mockedExchangeCode.mockResolvedValue(tokenResponse);
    const state = signState();
    await callbackGet(
      getReq(
        `/api/finance/integrations/quickbooks/callback?code=good-code&realmId=R-77&state=${encodeURIComponent(state)}`,
        undefined,
        `qbo_oauth_state=${state}`,
      ),
    );

    mockedRevoke.mockRejectedValue(new Error("revoke failed: 500"));
    const res = await disconnectPost(postReq("/api/finance/integrations/quickbooks/disconnect"));
    expect(res.status).toBe(200);
    expect(await getConnection("quickbooks")).toBeNull();
  });
});
