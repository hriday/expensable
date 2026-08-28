// Sage live connector (Task 6): forgets the stored Sage connection. Session auth has nothing to
// revoke remotely, so this only clears the local row.
import { NextRequest, NextResponse } from "next/server";
import { assertSameOrigin, requireRoleOr403 } from "@/lib/api-route";
import { disconnect as disconnectConnection } from "@/lib/integrations/connection-store";

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actorOr403 = await requireRoleOr403("FINANCE", "ADMIN");
  if (actorOr403 instanceof NextResponse) return actorOr403;

  await disconnectConnection("sage");
  return NextResponse.json({ ok: true });
}
