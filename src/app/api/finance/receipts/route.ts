import { NextRequest, NextResponse } from "next/server";
import { listReceiptsForFinance } from "@/lib/finance";
import { parseFinanceFilters } from "@/lib/finance-query";
import { tripLabel } from "@/lib/trip-label";
import { requireRoleOr403 } from "@/lib/api-route";

export async function GET(req: NextRequest) {
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const parsed = parseFinanceFilters(req.nextUrl.searchParams);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  // Query-screen drill-down is capped at 500 rows (matches QueryScreen's RESULT_LIMIT); the
  // CSV export route deliberately omits this limit so it returns every matching receipt.
  const receipts = await listReceiptsForFinance(parsed.filters, 500);
  // Plan 22 Task 5: trips are personal, so this cross-person surface swaps each receipt's
  // raw trip (name + owner email) for the finished owner-tagged label before it ships —
  // same shape-hygiene pattern as /api/receipts's tripLabel mapping.
  const shaped = receipts.map(({ trip, ...r }) => ({
    ...r,
    trip: trip ? { id: trip.id, label: tripLabel(trip, trip.owner) } : null,
  }));
  return NextResponse.json({ receipts: shaped });
}
