// Credential-based connect for the Sage live connector (Task 6). Sage has no OAuth redirect: the
// company credentials are validated by minting a throwaway session, then stored encrypted via the
// shared connection-store. The web-services user should be a dedicated, least-privilege
// integration user (see docs/deploy/setup-sage-live.md).
import { probeSession } from "@/lib/integrations/sage/xml/gateway";
import { saveConnection } from "@/lib/integrations/connection-store";
import type { SageCompanyCreds } from "@/lib/integrations/sage/client";

// The token/expiry columns are NOT NULL but session auth has no token lifetime — store a
// far-future sentinel the Sage client never consults (it mints a fresh session per call).
const SENTINEL_EXPIRES_AT = new Date("2999-12-31T00:00:00Z");

export async function validateAndSaveSageConnection(
  creds: SageCompanyCreds,
  actorId: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<{ companyId: string }> {
  // Throws SageApiError on bad sender or company creds — the route maps that to a 4xx.
  await probeSession(creds, fetchImpl);
  await saveConnection(
    "sage",
    creds.companyId,
    {
      accessToken: JSON.stringify({ userId: creds.userId, userPassword: creds.userPassword }),
      refreshToken: "",
      accessExpiresAt: SENTINEL_EXPIRES_AT,
      refreshExpiresAt: null,
    },
    actorId,
    creds.companyId,
  );
  return { companyId: creds.companyId };
}
