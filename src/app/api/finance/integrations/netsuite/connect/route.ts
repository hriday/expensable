import { NextResponse } from "next/server";
import { requireRoleOr403 } from "@/lib/api-route";
import { buildAuthorizeUrl, signState, pkce } from "@/lib/integrations/oauth";
import { netsuiteOAuthConfig } from "@/lib/integrations/netsuite/client";
import { STATE_COOKIE, PKCE_COOKIE, STATE_COOKIE_MAX_AGE_SECONDS, callbackRedirectUri } from "@/lib/integrations/netsuite/oauth-routes";

// NetSuite live connector: kicks off the OAuth2 authorization-code flow. FINANCE/ADMIN only.
// NetSuite REQUIRES PKCE, so we generate a code_verifier/challenge alongside the signed CSRF
// state; the verifier is stashed httpOnly for the callback to replay at token-exchange time.
export async function GET() {
  const actorOr403 = await requireRoleOr403("FINANCE", "ADMIN");
  if (actorOr403 instanceof NextResponse) return actorOr403;

  const state = signState();
  const { verifier, challenge } = pkce();
  const authorizeUrl = buildAuthorizeUrl({ ...netsuiteOAuthConfig(), redirectUri: callbackRedirectUri() }, state, { codeChallenge: challenge });

  const res = NextResponse.redirect(authorizeUrl, { status: 302 });
  const cookieOpts = {
    httpOnly: true as const,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    maxAge: STATE_COOKIE_MAX_AGE_SECONDS,
    path: "/api/finance/integrations/netsuite",
  };
  res.cookies.set(STATE_COOKIE, state, cookieOpts);
  res.cookies.set(PKCE_COOKIE, verifier, cookieOpts);
  return res;
}
