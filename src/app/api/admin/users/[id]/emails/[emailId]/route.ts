import { NextRequest, NextResponse } from "next/server";
import { removeAlternateEmail } from "@/lib/user-emails";
import { requireRoleOr403, mutationError, assertSameOrigin } from "@/lib/api-route";

// Plan 21: admins may REMOVE (never add) a user's alternate address. removeAlternateEmail's
// ownership check (row must belong to [id]) doubles as the "wrong user" guard, and the
// admin is the audit actor.
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string; emailId: string }> }) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("ADMIN");
  if (actor instanceof NextResponse) return actor;
  const { id, emailId } = await params;
  try {
    await removeAlternateEmail(id, emailId, actor.id);
    return new NextResponse(null, { status: 204 });
  } catch (e) {
    return mutationError(e, { fallback: "remove failed" });
  }
}
