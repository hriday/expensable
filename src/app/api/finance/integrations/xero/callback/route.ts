import { NextRequest, NextResponse } from "next/server";
import { requireRoleOr403 } from "@/lib/api-route";
import { exchangeCode, verifyState } from "@/lib/integrations/oauth";
import { HttpXeroClient, xeroOAuthConfig } from "@/lib/integrations/xero/client";
import { saveConnection } from "@/lib/integrations/connection-store";
import { STATE_COOKIE, callbackRedirectUri } from "@/lib/integrations/xero/oauth-routes";

// Xero live-connector (Task 6): Xero redirects the user's browser here after consent, with
// ?code=&state= (Xero does NOT put the org id in the callback query — unlike QuickBooks's
// realmId, the authorized org(s) are only discoverable via a separate GET /connections call
// made with the freshly-exchanged access token; see xero/client.ts's getConnections()).
// Deliberately does NOT call assertSameOrigin — this is a top-level navigation FROM
// login.xero.com, not a same-origin fetch/form-post, so it will never carry a same-origin
// Origin/Referer. The CSRF defense here is entirely the `state` param: it must (a) match the
// httpOnly cookie this app set in the connect step, byte for byte, AND (b) verify as an HMAC
// this app signed (verifyState). Either check failing means the request did not originate from
// an authorize() call this app itself made moments ago, so we reject and save nothing — no
// partial/lingering connection state on a rejected callback.
export async function GET(req: NextRequest) {
  const actorOr403 = await requireRoleOr403("FINANCE", "ADMIN");
  if (actorOr403 instanceof NextResponse) return actorOr403;
  const actor = actorOr403;

  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookieState = req.cookies.get(STATE_COOKIE)?.value;

  const reject = () => {
    const res = NextResponse.json({ error: "invalid oauth state" }, { status: 403 });
    res.cookies.delete(STATE_COOKIE);
    return res;
  };

  if (!state || !cookieState || state !== cookieState || !verifyState(state)) {
    return reject();
  }
  if (!code) {
    return reject();
  }

  let res: NextResponse;
  try {
    const tokens = await exchangeCode(xeroOAuthConfig(), code, callbackRedirectUri());

    // Xero's tenant step: the just-exchanged access token authorizes one or more orgs
    // (tenants); getConnections() doesn't send a tenant header, so tenantId:"" is fine here.
    const xeroClient = new HttpXeroClient({
      tenantId: "",
      getAccessToken: async () => tokens.accessToken,
      onAuthFail: async () => {},
    });
    const tenants = await xeroClient.getConnections();
    if (tenants.length === 0) {
      throw new Error("no Xero organisation authorized");
    }
    // Exactly one tenant → use it; several → the first (v1: single connection per provider).
    const tenant = tenants[0];

    await saveConnection("xero", tenant.tenantId, tokens, actor.id, tenant.tenantName);
    res = NextResponse.redirect(new URL("/finance/export", req.url), { status: 302 });
  } catch (e) {
    // Never let a token-exchange failure leak anything token-shaped — only the message.
    console.warn("[xero callback] exchangeCode/getConnections/saveConnection failed:", e instanceof Error ? e.message : e);
    res = NextResponse.json({ error: "xero connection failed" }, { status: 502 });
  }
  res.cookies.delete(STATE_COOKIE);
  return res;
}
