import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { setReportPaid } from "@/lib/payments";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

const patchSchema = z.object({ paid: z.boolean() }).strict();

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const { id } = await params;
  const data = await parseJsonBody(req, patchSchema);
  if (data instanceof NextResponse) return data;

  try {
    const result = await setReportPaid(actor.id, id, data.paid);
    return NextResponse.json({ paidAt: result.paidAt ? result.paidAt.toISOString() : null });
  } catch (e) {
    return mutationError(e, { fallback: "update failed" });
  }
}
