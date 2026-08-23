import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { listEntities, createEntity } from "@/lib/dimensions";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

export async function GET() {
  const actor = await requireRoleOr403("ADMIN");
  if (actor instanceof NextResponse) return actor;
  const entities = await listEntities();
  return NextResponse.json({ entities });
}

const createSchema = z.object({ name: z.string().trim().min(1), code: z.string().trim().min(1) }).strict();

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("ADMIN");
  if (actor instanceof NextResponse) return actor;
  const data = await parseJsonBody(req, createSchema);
  if (data instanceof NextResponse) return data;
  try {
    const entity = await createEntity(actor.id, data);
    return NextResponse.json({ entity }, { status: 201 });
  } catch (e) {
    return mutationError(e, { fallback: "create failed" });
  }
}
