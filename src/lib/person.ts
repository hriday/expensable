// Per-person finance drill-down: what one employee is owed, what's already been paid out,
// and how their spend breaks down by category. Built on top of the same aggregation
// primitives finance.ts already exposes (buildWhere's date basis, spendByCategory) so the
// person view stays consistent with the rest of the finance module rather than growing its
// own parallel filtering logic.
import { Prisma, ReportStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { receiptCadAmount, spendByCategory, type FinanceFilters } from "@/lib/finance";

export type ReportRow = {
  id: string;
  name: string;
  status: string;
  totalCad: string;
  receiptCount: number;
  decidedAt: string | null;
  sageExportedAt: string | null;
  paidAt: string | null;
  paidByName: string | null;
};

export type PersonOverview = {
  user: { id: string; displayName: string; email: string; managerName: string | null };
  unpaid: ReportRow[];
  paid: ReportRow[];
  owedTotal: string;
  spendByCategory: Array<{ categoryName: string; totalCad: string; receiptCount: number }>;
};

type ReportWithReceipts = {
  id: string;
  name: string;
  status: ReportStatus;
  decidedAt: Date | null;
  sageExportedAt: Date | null;
  paidAt: Date | null;
  paidBy: { displayName: string } | null;
  receipts: Array<{ total: Prisma.Decimal | null; homeAmount: Prisma.Decimal | null }>;
};

function reportTotalCad(report: ReportWithReceipts): number {
  return report.receipts.reduce((sum, r) => sum + receiptCadAmount(r), 0);
}

function toReportRow(report: ReportWithReceipts): ReportRow {
  return {
    id: report.id,
    name: report.name,
    status: report.status,
    totalCad: reportTotalCad(report).toFixed(2),
    receiptCount: report.receipts.length,
    decidedAt: report.decidedAt ? report.decidedAt.toISOString() : null,
    sageExportedAt: report.sageExportedAt ? report.sageExportedAt.toISOString() : null,
    paidAt: report.paidAt ? report.paidAt.toISOString() : null,
    paidByName: report.paidBy?.displayName ?? null,
  };
}

const REPORT_SELECT = {
  id: true,
  name: true,
  status: true,
  decidedAt: true,
  sageExportedAt: true,
  paidAt: true,
  paidBy: { select: { displayName: true } },
  receipts: { select: { total: true, homeAmount: true } },
} satisfies Prisma.ExpenseReportSelect;

/**
 * Builds the finance drill-down for a single person: money still owed to them (unpaid,
 * no date restriction - see below), what's already been paid out (bounded to `filters`'
 * range), and their category spend breakdown (also bounded to `filters`' range).
 *
 * Returns null when `userId` doesn't resolve to a user, so callers can 404 without
 * revealing whether the id ever existed (existence-hiding).
 *
 * Bucket semantics (binding, per Plan 8 Task 2):
 *  - unpaid: reports that are APPROVED and not yet marked paid (paidAt: null). No range
 *    restriction - money owed is owed regardless of the reporting window, so narrowing the
 *    window must never make an outstanding balance disappear from view.
 *  - paid: reports already marked paid (paidAt not null), scoped to `filters`' from/to via
 *    decidedAt - the report-level analogue of the receipt-level purchaseDate/createdAt basis
 *    buildWhere uses elsewhere (see sage.ts, which also treats decidedAt as a report's date
 *    of record for downstream reporting).
 *  - spendByCategory: delegates to finance.ts's spendByCategory (personId-scoped), so it
 *    shares the exact same receipt-level date basis and status set as every other finance
 *    aggregation in the app.
 */
export async function getPersonOverview(userId: string, filters: FinanceFilters): Promise<PersonOverview | null> {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, displayName: true, email: true, manager: { select: { displayName: true } } },
  });
  if (!user) return null;

  const decidedAtRange: Prisma.DateTimeFilter = {};
  if (filters.from) decidedAtRange.gte = new Date(`${filters.from}T00:00:00.000Z`);
  if (filters.to) decidedAtRange.lte = new Date(`${filters.to}T23:59:59.999Z`);

  const [unpaidReports, paidReports, categories] = await Promise.all([
    db.expenseReport.findMany({
      where: { ownerId: userId, status: ReportStatus.APPROVED, paidAt: null },
      select: REPORT_SELECT,
      orderBy: { decidedAt: "desc" },
    }),
    db.expenseReport.findMany({
      where: {
        ownerId: userId,
        // setReportPaid only ever stamps paidAt on an APPROVED report, so this is belt-and-
        // suspenders in practice - but asserting it here means this query's correctness
        // doesn't rest on that invariant continuing to hold in payments.ts.
        status: ReportStatus.APPROVED,
        paidAt: { not: null },
        ...(filters.from || filters.to ? { decidedAt: decidedAtRange } : {}),
      },
      select: REPORT_SELECT,
      orderBy: { decidedAt: "desc" },
    }),
    spendByCategory({ ...filters, personId: userId }),
  ]);

  const owedTotal = unpaidReports.reduce((sum, r) => sum + reportTotalCad(r), 0);

  return {
    user: {
      id: user.id,
      displayName: user.displayName,
      email: user.email,
      managerName: user.manager?.displayName ?? null,
    },
    unpaid: unpaidReports.map(toReportRow),
    paid: paidReports.map(toReportRow),
    owedTotal: owedTotal.toFixed(2),
    spendByCategory: categories.map((c) => ({ categoryName: c.name, totalCad: c.total.toFixed(2), receiptCount: c.count })),
  };
}
