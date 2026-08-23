import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { updateEntity } from "@/lib/dimensions";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

const patchSchema = z
  .object({
    name: z.string().trim().min(1).optional(),
    code: z.string().trim().min(1).optional(),
    active: z.boolean().optional(),
    isDefault: z.boolean().optional(),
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
    const entity = await updateEntity(actor.id, id, data);
    return NextResponse.json({ entity });
  } catch (e) {
    // "entity not found" -> 404; everything else (name/code required, /exists/, /default/
    // deactivate/promote guards, the concurrent-default-flip race message) falls through to
    // the 400 default, same house convention as the receipts category/entity routes.
    return mutationError(e, { mapNotFound: true, fallback: "update failed" });
  }
}
