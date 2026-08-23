import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { updateUserAdmin } from "@/lib/admin-users";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

const patchSchema = z
  .object({
    role: z.enum(["EMPLOYEE", "FINANCE", "ADMIN", "AUDITOR"]).optional(),
    managerId: z.string().nullable().optional(),
    departmentId: z.string().nullable().optional(),
    // M4 (session revocation, Plan 23 batch 5): admin disable/enable toggle.
    disabled: z.boolean().optional(),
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
    const user = await updateUserAdmin(actor.id, id, data);
    return NextResponse.json({ user });
  } catch (e) {
    return mutationError(e, { fallback: "update failed" });
  }
}
