import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { updateDepartment } from "@/lib/dimensions";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

const patchSchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    active: z.boolean().optional(),
  })
  .strict();

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("ADMIN");
  if (actor instanceof NextResponse) return actor;
  const { id } = await params;
  const data = await parseJsonBody(req, patchSchema);
  if (data instanceof NextResponse) return data;
  try {
    const department = await updateDepartment(actor.id, id, data);
    return NextResponse.json({ department });
  } catch (e) {
    return mutationError(e, { mapNotFound: true, fallback: "update failed" });
  }
}
