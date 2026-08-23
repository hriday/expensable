import { NextRequest, NextResponse } from "next/server";
import { spendSummary, spendByCategory, spendByMerchant, spendTrend } from "@/lib/finance";
import { parseFinanceFilters, trendWindow } from "@/lib/finance-query";
import { requireRoleOr403 } from "@/lib/api-route";

export async function GET(req: NextRequest) {
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const parsed = parseFinanceFilters(req.nextUrl.searchParams);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const { filters } = parsed;

  // The trend line always spans a trailing 12-month window ending at filters.to (or now
  // when absent), independent of filters.from - see trendWindow's doc comment.
  const trendFilters = { ...filters, ...trendWindow(filters) };

  const [summary, byCategory, byMerchant, trend] = await Promise.all([
    spendSummary(filters),
    spendByCategory(filters),
    spendByMerchant(filters),
    spendTrend(trendFilters, 12),
  ]);

  return NextResponse.json({ summary, byCategory, byMerchant, trend });
}
