import { NextResponse } from "next/server";
import { requireRoleOr403 } from "@/lib/api-route";
import { buildAuthorizeUrl, signState } from "@/lib/integrations/oauth";
import { xeroOAuthConfig } from "@/lib/integrations/xero/client";
import { STATE_COOKIE, STATE_COOKIE_MAX_AGE_SECONDS, callbackRedirectUri } from "@/lib/integrations/xero/oauth-routes";

// Xero live-connector (Task 6): kicks off the Xero OAuth2 authorization-code flow.
// FINANCE/ADMIN only — this is what lets someone bind the app to a Xero organisation.
// The CSRF `state` is a signed, stateless nonce (see oauth.ts's signState/verifyState) that we
// ALSO stash in an httpOnly cookie, so the callback can confirm the redirect it received really
// originated from a state we (this browser) issued, without a server-side session store.
export async function GET() {
  const actorOr403 = await requireRoleOr403("FINANCE", "ADMIN");
  if (actorOr403 instanceof NextResponse) return actorOr403;

  const state = signState();
  const authorizeUrl = buildAuthorizeUrl({ ...xeroOAuthConfig(), redirectUri: callbackRedirectUri() }, state);

  const res = NextResponse.redirect(authorizeUrl, { status: 302 });
  res.cookies.set(STATE_COOKIE, state, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: STATE_COOKIE_MAX_AGE_SECONDS,
    path: "/api/finance/integrations/xero",
  });
  return res;
}
