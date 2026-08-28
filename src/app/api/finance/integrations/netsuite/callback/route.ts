import { NextRequest, NextResponse } from "next/server";
import { requireRoleOr403 } from "@/lib/api-route";
import { exchangeCode, verifyState } from "@/lib/integrations/oauth";
import { netsuiteOAuthConfig } from "@/lib/integrations/netsuite/client";
import { saveConnection } from "@/lib/integrations/connection-store";
import { STATE_COOKIE, PKCE_COOKIE, callbackRedirectUri } from "@/lib/integrations/netsuite/oauth-routes";

// NetSuite redirects the user's browser here after consent, with ?code=&state=. Origin-exempt
// (top-level navigation FROM NetSuite, never a same-origin fetch), so the CSRF defense is the
// `state` param: it must match the httpOnly cookie byte-for-byte AND verify as our HMAC. NetSuite
// requires PKCE, so we replay the code_verifier (stashed in a second httpOnly cookie at connect
// time) at token exchange. The account id is our own env value (realmId) — no realm discovery step.
export async function GET(req: NextRequest) {
  const actorOr403 = await requireRoleOr403("FINANCE", "ADMIN");
  if (actorOr403 instanceof NextResponse) return actorOr403;
  const actor = actorOr403;

  const url = new URL(req.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const cookieState = req.cookies.get(STATE_COOKIE)?.value;
  const verifier = req.cookies.get(PKCE_COOKIE)?.value;

  const reject = () => {
    const res = NextResponse.json({ error: "invalid oauth state" }, { status: 403 });
    res.cookies.delete(STATE_COOKIE);
    res.cookies.delete(PKCE_COOKIE);
    return res;
  };

  if (!state || !cookieState || state !== cookieState || !verifyState(state) || !verifier) return reject();
  if (!code) return reject();

  let res: NextResponse;
  try {
    const tokens = await exchangeCode(netsuiteOAuthConfig(), code, callbackRedirectUri(), fetch, { codeVerifier: verifier });
    const accountId = process.env.NETSUITE_ACCOUNT_ID ?? "";
    await saveConnection("netsuite", accountId, tokens, actor.id, `NetSuite ${accountId}`);
    res = NextResponse.redirect(new URL("/finance/export", req.url), { status: 302 });
  } catch (e) {
    console.warn("[netsuite callback] exchangeCode/saveConnection failed:", e instanceof Error ? e.message : e);
    res = NextResponse.json({ error: "netsuite connection failed" }, { status: 502 });
  }
  res.cookies.delete(STATE_COOKIE);
  res.cookies.delete(PKCE_COOKIE);
  return res;
}
