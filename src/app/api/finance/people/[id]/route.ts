import { NextRequest, NextResponse } from "next/server";
import { getPersonOverview } from "@/lib/person";
import { parseFinanceFilters } from "@/lib/finance-query";
import { requireRoleOr403 } from "@/lib/api-route";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const parsed = parseFinanceFilters(req.nextUrl.searchParams);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const { id } = await params;
  const overview = await getPersonOverview(id, parsed.filters);
  // Existence-hiding: an unknown id gets the same 404 shape as any other not-found
  // resource, rather than a distinguishable "person not found" error.
  if (!overview) return NextResponse.json({ error: "not found" }, { status: 404 });

  return NextResponse.json(overview);
}
