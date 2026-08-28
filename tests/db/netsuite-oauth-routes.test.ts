import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { PrismaClient, Role } from "@prisma/client";

vi.mock("@/auth", () => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));
vi.mock("@/lib/integrations/oauth", async () => {
  const actual = await vi.importActual<typeof import("@/lib/integrations/oauth")>("@/lib/integrations/oauth");
  return { ...actual, exchangeCode: vi.fn() };
});

import { auth } from "@/auth";
import { signState } from "@/lib/integrations/oauth";
import * as oauth from "@/lib/integrations/oauth";
import { getConnection, disconnect as disconnectStore } from "@/lib/integrations/connection-store";
import { GET as connectGet } from "@/app/api/finance/integrations/netsuite/connect/route";
import { GET as callbackGet } from "@/app/api/finance/integrations/netsuite/callback/route";
import { POST as disconnectPost } from "@/app/api/finance/integrations/netsuite/disconnect/route";

const mockedAuth = vi.mocked(auth);
const mockedExchangeCode = vi.mocked(oauth.exchangeCode);
const db = new PrismaClient();

const orig = {
  key: process.env.APP_ENCRYPTION_KEY,
  appUrl: process.env.APP_URL,
  acct: process.env.NETSUITE_ACCOUNT_ID,
  cid: process.env.NETSUITE_CLIENT_ID,
  secret: process.env.NETSUITE_CLIENT_SECRET,
};

beforeAll(() => {
  process.env.APP_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
  process.env.APP_URL = "http://localhost:3000";
  process.env.NETSUITE_ACCOUNT_ID = "1234567_SB1";
  process.env.NETSUITE_CLIENT_ID = "test-client-id";
  process.env.NETSUITE_CLIENT_SECRET = "test-client-secret";
});

afterAll(async () => {
  process.env.APP_ENCRYPTION_KEY = orig.key;
  process.env.APP_URL = orig.appUrl;
  process.env.NETSUITE_ACCOUNT_ID = orig.acct;
  process.env.NETSUITE_CLIENT_ID = orig.cid;
  process.env.NETSUITE_CLIENT_SECRET = orig.secret;
  await disconnectStore("netsuite");
  await db.$disconnect();
});

beforeEach(async () => {
  await disconnectStore("netsuite");
  mockedExchangeCode.mockReset();
});

async function mkUser(tag: string, role: Role = Role.FINANCE) {
  return db.user.create({ data: { email: `${tag}-${Date.now()}-${Math.random()}@ns-oauth-rt.test`, displayName: tag, role } });
}
function asUser(u: { id: string; role: Role }) {
  mockedAuth.mockResolvedValue({ user: { id: u.id, role: u.role } } as never);
}
function getReq(url: string, cookie?: string) {
  const h = new Headers();
  if (cookie) h.set("cookie", cookie);
  return new NextRequest(`http://localhost:3000${url}`, { headers: h });
}
function postReq(url: string, origin = "http://localhost:3000") {
  return new NextRequest(`http://localhost:3000${url}`, { method: "POST", headers: { Origin: origin } });
}
function cookieValue(res: Response, name: string): string | null {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const all = headers.getSetCookie ? headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
  const match = all.find((c) => c.startsWith(`${name}=`));
  return match ? match.split(";")[0].split("=")[1] : null;
}

const tokenResponse = { accessToken: "AT-live", refreshToken: "RT-live", accessExpiresAt: new Date(Date.now() + 3600e3) };

describe("GET /api/finance/integrations/netsuite/connect", () => {
  it("403s for an EMPLOYEE", async () => {
    asUser(await mkUser("connect-emp", Role.EMPLOYEE));
    expect((await connectGet()).status).toBe(403);
  });

  it("302s to the account authorize URL with code_challenge, and sets state + pkce cookies, for FINANCE", async () => {
    asUser(await mkUser("connect-fin"));
    const res = await connectGet();
    expect(res.status).toBe(302);
    const location = res.headers.get("location")!;
    expect(location).toMatch(/^https:\/\/1234567-sb1\.app\.netsuite\.com\/app\/login\/oauth2\/authorize\.nl\?/);
    const locUrl = new URL(location);
    expect(locUrl.searchParams.get("code_challenge")).toBeTruthy();
    expect(locUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(locUrl.searchParams.get("scope")).toBe("rest_webservices");
    const state = locUrl.searchParams.get("state");
    expect(cookieValue(res, "netsuite_oauth_state")).toBe(state);
    expect(cookieValue(res, "netsuite_pkce_verifier")).toBeTruthy();
  });
});

describe("GET /api/finance/integrations/netsuite/callback", () => {
  it("403s and saves nothing when the pkce verifier cookie is missing", async () => {
    asUser(await mkUser("cb-noverifier"));
    const state = signState();
    const res = await callbackGet(getReq(`/api/finance/integrations/netsuite/callback?code=abc&state=${encodeURIComponent(state)}`, `netsuite_oauth_state=${state}`));
    expect(res.status).toBe(403);
    expect(await getConnection("netsuite")).toBeNull();
    expect(mockedExchangeCode).not.toHaveBeenCalled();
  });

  it("403s when state doesn't match the cookie", async () => {
    asUser(await mkUser("cb-mismatch"));
    const state = signState();
    const other = signState();
    const res = await callbackGet(getReq(`/api/finance/integrations/netsuite/callback?code=abc&state=${encodeURIComponent(state)}`, `netsuite_oauth_state=${other}; netsuite_pkce_verifier=VER`));
    expect(res.status).toBe(403);
    expect(mockedExchangeCode).not.toHaveBeenCalled();
  });

  it("exchanges code WITH the pkce verifier, saves the connection (realmId = account id), redirects", async () => {
    asUser(await mkUser("cb-ok"));
    mockedExchangeCode.mockResolvedValue(tokenResponse);
    const state = signState();
    const res = await callbackGet(getReq(`/api/finance/integrations/netsuite/callback?code=good-code&state=${encodeURIComponent(state)}`, `netsuite_oauth_state=${state}; netsuite_pkce_verifier=VER-XYZ`));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("/finance/export");
    expect(mockedExchangeCode).toHaveBeenCalledWith(expect.anything(), "good-code", expect.stringContaining("/netsuite/callback"), expect.anything(), { codeVerifier: "VER-XYZ" });
    const conn = await getConnection("netsuite");
    expect(conn!.realmId).toBe("1234567_SB1");
    expect(conn!.accessToken).toBe("AT-live");
  });
});

describe("POST /api/finance/integrations/netsuite/disconnect", () => {
  it("403s a bad origin even for FINANCE", async () => {
    asUser(await mkUser("dc-badorigin"));
    expect((await disconnectPost(postReq("/api/finance/integrations/netsuite/disconnect", "http://evil.example.com"))).status).toBe(403);
  });

  it("removes the connection for FINANCE", async () => {
    asUser(await mkUser("dc-ok"));
    mockedExchangeCode.mockResolvedValue(tokenResponse);
    const state = signState();
    await callbackGet(getReq(`/api/finance/integrations/netsuite/callback?code=c&state=${encodeURIComponent(state)}`, `netsuite_oauth_state=${state}; netsuite_pkce_verifier=V`));
    expect(await getConnection("netsuite")).not.toBeNull();
    const res = await disconnectPost(postReq("/api/finance/integrations/netsuite/disconnect"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(await getConnection("netsuite")).toBeNull();
  });
});
