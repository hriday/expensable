import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { updateCategory } from "@/lib/categories";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

const patchSchema = z.object({
  name: z.string().trim().min(1).optional(),
  description: z.string().trim().min(1).optional(),
  sageCode: z.string().trim().min(1).nullable().optional(),
  active: z.boolean().optional(),
});

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;
  const { id } = await params;
  const data = await parseJsonBody(req, patchSchema);
  if (data instanceof NextResponse) return data;
  try {
    const category = await updateCategory(actor.id, id, data);
    return NextResponse.json({ category });
  } catch (e) {
    return mutationError(e, { fallback: "update failed" });
  }
}
