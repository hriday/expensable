import { NextRequest, NextResponse } from "next/server";
import { assertSameOrigin, requireRoleOr403 } from "@/lib/api-route";
import { disconnect as disconnectConnection } from "@/lib/integrations/connection-store";

// NetSuite live connector: forgets the stored connection. NetSuite has no standard token-revoke
// endpoint, so this just clears the local row (the stored refresh token becomes unusable once
// removed).
export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actorOr403 = await requireRoleOr403("FINANCE", "ADMIN");
  if (actorOr403 instanceof NextResponse) return actorOr403;

  await disconnectConnection("netsuite");
  return NextResponse.json({ ok: true });
}
