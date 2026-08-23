import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { createCategory } from "@/lib/categories";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

export async function GET() {
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;
  const categories = await db.category.findMany({ orderBy: { name: "asc" } });
  return NextResponse.json({ categories });
}

const createSchema = z.object({
  name: z.string().trim().min(1),
  description: z.string().trim().min(1),
  sageCode: z.string().trim().min(1).optional(),
});

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;
  const data = await parseJsonBody(req, createSchema);
  if (data instanceof NextResponse) return data;
  try {
    const category = await createCategory(actor.id, data);
    return NextResponse.json({ category }, { status: 201 });
  } catch (e) {
    return mutationError(e, { fallback: "create failed" });
  }
}
