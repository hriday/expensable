import { NextRequest, NextResponse } from "next/server";
import { itcByPeriod } from "@/lib/finance";
import { parseYear } from "@/lib/finance-query";
import { requireRoleOr403 } from "@/lib/api-route";

export async function GET(req: NextRequest) {
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const parsed = parseYear(req.nextUrl.searchParams);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const periods = await itcByPeriod(parsed.year);
  return NextResponse.json({ periods });
}
