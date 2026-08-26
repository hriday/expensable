import { NextRequest, NextResponse } from "next/server";
import { assertSameOrigin, requireRoleOr403 } from "@/lib/api-route";
import { revoke } from "@/lib/integrations/oauth";
import { qboOAuthConfig } from "@/lib/integrations/quickbooks/client";
import { getConnection, disconnect as disconnectConnection } from "@/lib/integrations/connection-store";

// QuickBooks live-connector (Task 8): tears down the stored connection. Best-effort revoke —
// Intuit revoking the refresh token invalidates the paired access token too, but if Intuit's
// revoke call itself fails (network blip, already-revoked, etc.) we still want to forget our
// stored connection locally, so a revoke failure is swallowed (logged, not thrown) rather than
// blocking the local disconnect.
export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;

  const actorOr403 = await requireRoleOr403("FINANCE", "ADMIN");
  if (actorOr403 instanceof NextResponse) return actorOr403;

  const connection = await getConnection("quickbooks");
  if (connection) {
    try {
      await revoke(qboOAuthConfig(), connection.refreshToken);
    } catch (e) {
      console.warn("[qbo disconnect] revoke failed:", e instanceof Error ? e.message : e);
    }
  }

  await disconnectConnection("quickbooks");
  return NextResponse.json({ ok: true });
}
