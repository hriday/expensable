import { NextRequest, NextResponse } from "next/server";
import { Prisma, ReportStatus } from "@prisma/client";
import { auth } from "@/auth";
import { db } from "@/lib/db";
import { spendSummary, spendByCategory, spendByMerchant, spendTrend, receiptCadAmount, round2 } from "@/lib/finance";
import { parseFinanceFilters, trendWindow } from "@/lib/finance-query";

// Plan 19 (the ONE hard security rule): personId comes EXCLUSIVELY from the session below -
// never from a query param, so a crafted request can never aggregate another user's spend.
// Any of these appearing in the query string is REJECTED with 400 (not silently ignored or
// stripped) so nobody mistakes one for a supported filter. personId/entityId/departmentId are
// the identity-crossing ones the plan names explicitly; tripId/categoryId/jurisdiction are
// rejected too, matching the plan's own "accepts only window params (from/to) and optional
// status" contract — this personal dashboard has no UI for narrowing by any of the six, so
// there's nothing legitimate a caller would be doing by sending one.
const REJECTED_FILTER_KEYS = ["personId", "entityId", "departmentId", "tripId", "categoryId", "jurisdiction"];

// The "unfiled / draft" info line (Global Constraints): the user's own receipts NOT on a
// submitted/approved report — reportId null (never filed) OR the report is still DRAFT or
// was REJECTED back to them — within the same purchaseDate-else-createdAt window the rest of
// the dashboard uses (buildWhere's own date-fallback pattern in finance.ts, duplicated here
// since that function is private to this module and forces SUBMITTED/APPROVED, the opposite
// of what this query needs).
function unfiledOrDraftWhere(userId: string, from: string, to: string): Prisma.ReceiptWhereInput {
  const range: Prisma.DateTimeFilter = { gte: new Date(`${from}T00:00:00.000Z`), lte: new Date(`${to}T23:59:59.999Z`) };
  return {
    ownerId: userId,
    AND: [
      { OR: [{ reportId: null }, { report: { status: { in: [ReportStatus.DRAFT, ReportStatus.REJECTED] } } }] },
      { OR: [{ purchaseDate: { not: null, ...range } }, { purchaseDate: null, createdAt: range }] },
    ],
  };
}

/**
 * Personal spend dashboard data (Plan 19, user: "there is value in showing a regular user
 * the reports and graphs of their individual expenses"). Every signed-in user, any role - the
 * data is always scoped to the caller's own receipts (see REJECTED_FILTER_KEYS above). Mirrors
 * GET /api/finance/summary's shape/composition exactly (same spendSummary/spendByCategory/
 * spendByMerchant/spendTrend calls, same trailing-12-month trend window), plus two additions
 * scoped to this page: `unfiled` (count + CAD total of receipts not yet on a filed report,
 * within the window) and `recentReceipts` (the user's last 10 receipts overall, by
 * purchaseDate-else-createdAt desc - NOT windowed, a general "recent activity" feed
 * independent of whatever range is currently selected).
 */
export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const userId = session.user.id;

  const searchParams = req.nextUrl.searchParams;
  const rejected = REJECTED_FILTER_KEYS.filter((k) => searchParams.has(k));
  if (rejected.length > 0) {
    return NextResponse.json(
      { error: `unsupported filter(s): ${rejected.join(", ")} — this endpoint is always scoped to your own spend` },
      { status: 400 }
    );
  }

  const parsed = parseFinanceFilters(searchParams);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  // personId FORCED here, exclusively from the session - REJECTED_FILTER_KEYS above
  // guarantees parsed.filters.personId is always undefined by this point regardless.
  const filters = { ...parsed.filters, personId: userId };

  // The trend line always spans a trailing 12-month window ending at filters.to (or now when
  // absent), independent of filters.from - same contract as /api/finance/summary.
  const trendFilters = { ...filters, ...trendWindow(filters) };

  const [summary, byCategory, byMerchant, trend, unfiledReceipts, recentReceipts] = await Promise.all([
    spendSummary(filters),
    spendByCategory(filters),
    spendByMerchant(filters),
    spendTrend(trendFilters, 12),
    db.receipt.findMany({
      where: unfiledOrDraftWhere(userId, filters.from!, filters.to!),
      select: { total: true, homeAmount: true },
    }),
    db.receipt.findMany({
      where: { ownerId: userId },
      orderBy: [{ purchaseDate: "desc" }, { createdAt: "desc" }],
      take: 10,
      select: {
        id: true,
        merchant: true,
        merchantNormalized: true,
        purchaseDate: true,
        createdAt: true,
        total: true,
        homeAmount: true,
        currency: true,
        category: { select: { name: true } },
      },
    }),
  ]);

  return NextResponse.json({
    summary,
    byCategory,
    byMerchant,
    trend,
    unfiled: {
      count: unfiledReceipts.length,
      total: round2(unfiledReceipts.reduce((sum, r) => sum + receiptCadAmount(r), 0)),
    },
    // owner always has access to /receipts/[id] (canAccessReceipt) - the recent-receipts
    // list links straight there.
    recentReceipts: recentReceipts.map((r) => ({
      id: r.id,
      merchant: r.merchantNormalized ?? r.merchant ?? "Unknown",
      purchaseDate: r.purchaseDate ? r.purchaseDate.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
      amountCad: receiptCadAmount(r),
      currency: r.currency,
      categoryName: r.category?.name ?? null,
    })),
  });
}
