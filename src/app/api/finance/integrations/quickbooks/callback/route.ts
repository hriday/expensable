import { NextRequest, NextResponse } from "next/server";
import { requireRoleOr403 } from "@/lib/api-route";
import { exchangeCode, verifyState } from "@/lib/integrations/oauth";
import { qboOAuthConfig } from "@/lib/integrations/quickbooks/client";
import { saveConnection } from "@/lib/integrations/connection-store";
import { STATE_COOKIE, callbackRedirectUri } from "@/lib/integrations/quickbooks/oauth-routes";

// QuickBooks live-connector (Task 8): Intuit redirects the user's browser here after consent,
// with ?code=&state=&realmId=. Deliberately does NOT call assertSameOrigin — this is a
// top-level navigation FROM accounts.intuit.com, not a same-origin fetch/form-post, so it will
// never carry a same-origin Origin/Referer. The CSRF defense here is entirely the `state`
// param: it must (a) match the httpOnly cookie this app set in the connect step, byte for
// byte, AND (b) verify as an HMAC this app signed (verifyState). Either check failing means the
// request did not originate from an authorize() call this app itself made moments ago, so we
// reject and save nothing — no partial/lingering connection state on a rejected callback.
export async function GET(req: NextRequest) {
  const actorOr403 = await requireRoleOr403("FINANCE", "ADMIN");
  if (actorOr403 instanceof NextResponse) return actorOr403;
  const actor = actorOr403;

  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const realmId = url.searchParams.get("realmId");
  const cookieState = req.cookies.get(STATE_COOKIE)?.value;

  const reject = () => {
    const res = NextResponse.json({ error: "invalid oauth state" }, { status: 403 });
    res.cookies.delete(STATE_COOKIE);
    return res;
  };

  if (!state || !cookieState || state !== cookieState || !verifyState(state)) {
    return reject();
  }
  if (!code || !realmId) {
    return reject();
  }

  let res: NextResponse;
  try {
    const tokens = await exchangeCode(qboOAuthConfig(), code, callbackRedirectUri());
    await saveConnection("quickbooks", realmId, tokens, actor.id);
    res = NextResponse.redirect(new URL("/finance/export", req.url), { status: 302 });
  } catch (e) {
    // Never let a token-exchange failure leak anything token-shaped — only the message.
    console.warn("[qbo callback] exchangeCode/saveConnection failed:", e instanceof Error ? e.message : e);
    res = NextResponse.json({ error: "quickbooks connection failed" }, { status: 502 });
  }
  res.cookies.delete(STATE_COOKIE);
  return res;
}
