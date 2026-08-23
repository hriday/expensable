import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { createPreprovisionedUser } from "@/lib/admin-users";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

const USER_SELECT = {
  id: true, displayName: true, email: true, role: true, managerId: true, entraOid: true, phoneVerifiedAt: true,
} as const;

export async function GET() {
  const actor = await requireRoleOr403("ADMIN");
  if (actor instanceof NextResponse) return actor;
  const users = await db.user.findMany({ orderBy: { displayName: "asc" }, select: USER_SELECT });
  return NextResponse.json({ users });
}

const createSchema = z.object({ email: z.string(), displayName: z.string().optional() });

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("ADMIN");
  if (actor instanceof NextResponse) return actor;
  const data = await parseJsonBody(req, createSchema);
  if (data instanceof NextResponse) return data;
  try {
    const user = await createPreprovisionedUser(actor.id, data.email, data.displayName);
    return NextResponse.json({ user }, { status: 201 });
  } catch (e) {
    return mutationError(e, { fallback: "create failed" });
  }
}
