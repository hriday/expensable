import { Prisma, ReportStatus, TaxType } from "@prisma/client";
import { db } from "@/lib/db";
import { JURISDICTION_NONE } from "@/lib/finance-query";

// Finance-wide filters shared by every aggregation in this module. Date range applies to
// receipt.purchaseDate, falling back to createdAt when purchaseDate is null (e.g. a receipt
// whose date couldn't be extracted). Status defaults to both SUBMITTED and APPROVED reports;
// narrowing to a single status is opt-in via `status`. Receipts with no report (reportId
// null) or reports still in DRAFT/REJECTED are always excluded.
export type FinanceFilters = {
  from?: string;
  to?: string;
  personId?: string;
  tripId?: string;
  categoryId?: string;
  jurisdiction?: string;
  status?: "SUBMITTED" | "APPROVED";
  // Sage dimensions (Plan 13 Task 2): entityId narrows to receipts stamped with that Entity
  // (LOCATION_ID); departmentId narrows via the receipt's OWNER's Department (DEPT_ID) — a
  // per-user dimension, not per-receipt, so it's applied through the `owner` relation.
  entityId?: string;
  departmentId?: string;
};

const DEFAULT_STATUSES: ReportStatus[] = [ReportStatus.SUBMITTED, ReportStatus.APPROVED];

// Exported for callers that sum several already-CAD-converted amounts (e.g. submitReport's
// auto-approve threshold check) and need to round the *sum*, not just each addend —
// floating-point addition of two already-rounded amounts can still drift off a 2-decimal
// value (0.07 + 0.08 = 0.15000000000000002), which matters right at an inclusive threshold
// boundary.
export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function cadAmount(r: { homeAmount: Prisma.Decimal | null; total: Prisma.Decimal | null }): number {
  const v = r.homeAmount ?? r.total;
  return v ? Number(v) : 0;
}

function taxCadAmount(t: { amount: Prisma.Decimal; homeAmount: Prisma.Decimal | null }): number {
  return Number(t.homeAmount ?? t.amount);
}

// --- Period helpers (pure, exportable so tests can pin them) ---

export function periodKeyMonth(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export function quarterKey(date: Date): string {
  const y = date.getUTCFullYear();
  const q = Math.floor(date.getUTCMonth() / 3) + 1;
  return `${y}-Q${q}`;
}

function monthStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function addMonths(date: Date, n: number): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + n, 1));
}

// Resolves the [start, end] calendar-month window a trend should cover: both filters given
// -> exactly that span; only one given -> anchor on it and extend `months` periods in the
// natural direction; neither given -> the trailing `months` months ending this month.
function resolveMonthWindow(filters: FinanceFilters, months: number): { start: Date; end: Date } {
  const fromMonth = filters.from ? monthStart(new Date(filters.from)) : undefined;
  const toMonth = filters.to ? monthStart(new Date(filters.to)) : undefined;

  if (fromMonth && toMonth) return { start: fromMonth, end: toMonth };
  if (fromMonth && !toMonth) return { start: fromMonth, end: addMonths(fromMonth, months - 1) };
  if (!fromMonth && toMonth) return { start: addMonths(toMonth, -(months - 1)), end: toMonth };
  const end = monthStart(new Date());
  return { start: addMonths(end, -(months - 1)), end };
}

// --- Where-clause building ---

function buildWhere(filters: FinanceFilters): Prisma.ReceiptWhereInput {
  const statuses: ReportStatus[] = filters.status ? [filters.status as ReportStatus] : DEFAULT_STATUSES;
  const where: Prisma.ReceiptWhereInput = {
    report: { status: { in: statuses } },
  };
  if (filters.personId) where.ownerId = filters.personId;
  if (filters.tripId) where.tripId = filters.tripId;
  if (filters.categoryId) where.categoryId = filters.categoryId;
  // JURISDICTION_NONE selects receipts whose jurisdiction is null (failed scans, manual
  // entries) — without it those rows appear under "All" but under no specific jurisdiction,
  // so the specific filters would never sum back to the "All" total.
  if (filters.jurisdiction) {
    where.jurisdiction = filters.jurisdiction === JURISDICTION_NONE ? null : filters.jurisdiction;
  }
  if (filters.entityId) where.entityId = filters.entityId;
  if (filters.departmentId) where.owner = { departmentId: filters.departmentId };

  if (filters.from || filters.to) {
    const range: Prisma.DateTimeFilter = {};
    if (filters.from) range.gte = new Date(`${filters.from}T00:00:00.000Z`);
    if (filters.to) range.lte = new Date(`${filters.to}T23:59:59.999Z`);
    // purchaseDate is preferred when present; fall back to createdAt only when it's null.
    where.OR = [
      { purchaseDate: { not: null, ...range } },
      { purchaseDate: null, createdAt: range },
    ];
  }
  return where;
}

// --- Aggregations ---
// Prisma's groupBy can't group on COALESCE(homeAmount, total) or COALESCE(merchantNormalized,
// merchant) directly, and the datasets these aggregate over are bounded (a company's
// submitted/approved receipts), so we fetch the needed fields and roll them up in JS.

export async function spendByCategory(
  filters: FinanceFilters
): Promise<Array<{ categoryId: string | null; name: string; total: number; count: number }>> {
  const receipts = await db.receipt.findMany({
    where: buildWhere(filters),
    select: { categoryId: true, category: { select: { name: true } }, homeAmount: true, total: true },
  });

  const byKey = new Map<string, { categoryId: string | null; name: string; total: number; count: number }>();
  for (const r of receipts) {
    const key = r.categoryId ?? "__uncategorized__";
    const entry = byKey.get(key) ?? {
      categoryId: r.categoryId,
      name: r.categoryId ? (r.category?.name ?? "Uncategorized") : "Uncategorized",
      total: 0,
      count: 0,
    };
    entry.total += cadAmount(r);
    entry.count += 1;
    byKey.set(key, entry);
  }

  return [...byKey.values()].map((e) => ({ ...e, total: round2(e.total) })).sort((a, b) => b.total - a.total);
}

export async function spendByMerchant(
  filters: FinanceFilters
): Promise<Array<{ merchant: string; total: number; count: number }>> {
  const receipts = await db.receipt.findMany({
    where: buildWhere(filters),
    select: { merchant: true, merchantNormalized: true, homeAmount: true, total: true },
  });

  const byMerchant = new Map<string, { merchant: string; total: number; count: number }>();
  for (const r of receipts) {
    const merchant = r.merchantNormalized ?? r.merchant ?? "Unknown";
    const entry = byMerchant.get(merchant) ?? { merchant, total: 0, count: 0 };
    entry.total += cadAmount(r);
    entry.count += 1;
    byMerchant.set(merchant, entry);
  }

  return [...byMerchant.values()].map((e) => ({ ...e, total: round2(e.total) })).sort((a, b) => b.total - a.total);
}

export async function spendTrend(
  filters: FinanceFilters,
  months = 12
): Promise<Array<{ period: string; total: number }>> {
  const { start, end } = resolveMonthWindow(filters, months);
  const rangeFrom = start.toISOString().slice(0, 10);
  const rangeToDate = addMonths(end, 1);
  rangeToDate.setUTCDate(rangeToDate.getUTCDate() - 1); // last day of `end`'s month
  const rangeTo = rangeToDate.toISOString().slice(0, 10);

  const receipts = await db.receipt.findMany({
    where: buildWhere({ ...filters, from: rangeFrom, to: rangeTo }),
    select: { purchaseDate: true, createdAt: true, homeAmount: true, total: true },
  });

  const totals = new Map<string, number>();
  let cursor = start;
  while (cursor.getTime() <= end.getTime()) {
    totals.set(periodKeyMonth(cursor), 0);
    cursor = addMonths(cursor, 1);
  }

  for (const r of receipts) {
    const effectiveDate = r.purchaseDate ?? r.createdAt;
    const key = periodKeyMonth(effectiveDate);
    if (totals.has(key)) totals.set(key, totals.get(key)! + cadAmount(r));
  }

  return [...totals.entries()].map(([period, total]) => ({ period, total: round2(total) }));
}

export async function spendSummary(
  filters: FinanceFilters
): Promise<{ total: number; count: number; taxTotal: number; reclaimableTotal: number }> {
  const receipts = await db.receipt.findMany({
    where: buildWhere(filters),
    select: {
      homeAmount: true,
      total: true,
      taxes: { select: { amount: true, homeAmount: true, reclaimable: true } },
    },
  });

  let total = 0;
  let taxTotal = 0;
  let reclaimableTotal = 0;
  for (const r of receipts) {
    total += cadAmount(r);
    for (const t of r.taxes) {
      const v = taxCadAmount(t);
      taxTotal += v;
      if (t.reclaimable) reclaimableTotal += v;
    }
  }

  return {
    total: round2(total),
    count: receipts.length,
    taxTotal: round2(taxTotal),
    reclaimableTotal: round2(reclaimableTotal),
  };
}

export async function itcByPeriod(
  year: number
): Promise<Array<{ period: string; gstHst: number; qst: number; total: number; receiptCount: number }>> {
  const from = new Date(Date.UTC(year, 0, 1));
  const to = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999));

  const receipts = await db.receipt.findMany({
    where: {
      report: { status: { in: DEFAULT_STATUSES } },
      OR: [
        { purchaseDate: { not: null, gte: from, lte: to } },
        { purchaseDate: null, createdAt: { gte: from, lte: to } },
      ],
    },
    select: {
      purchaseDate: true,
      createdAt: true,
      taxes: { where: { reclaimable: true }, select: { type: true, amount: true, homeAmount: true } },
    },
  });

  const quarters = [1, 2, 3, 4].map((q) => ({
    period: `${year}-Q${q}`,
    gstHst: 0,
    qst: 0,
    total: 0,
    receiptCount: 0,
  }));

  for (const r of receipts) {
    if (r.taxes.length === 0) continue;
    const effectiveDate = r.purchaseDate ?? r.createdAt;
    const key = quarterKey(effectiveDate);
    const bucket = quarters.find((q) => q.period === key);
    if (!bucket) continue;

    for (const t of r.taxes) {
      const v = taxCadAmount(t);
      if (t.type === TaxType.GST || t.type === TaxType.HST) bucket.gstHst += v;
      else if (t.type === TaxType.QST) bucket.qst += v;
    }
    bucket.receiptCount += 1;
  }

  return quarters.map((q) => ({
    period: q.period,
    gstHst: round2(q.gstHst),
    qst: round2(q.qst),
    total: round2(q.gstHst + q.qst),
    receiptCount: q.receiptCount,
  }));
}

// `limit` is optional and unbounded when omitted - Prisma treats `take: undefined` the same
// as not passing `take` at all. The query screen (/api/finance/receipts) passes the fixed
// 500-row cap explicitly; the CSV export route omits `limit` entirely so a >500-row export
// still contains every matching receipt (its sum must agree with the dashboard's unbounded
// aggregates - see finding 1 of the Plan 5 final review).
export async function listReceiptsForFinance(filters: FinanceFilters, limit?: number) {
  return db.receipt.findMany({
    where: buildWhere(filters),
    include: {
      owner: {
        select: {
          id: true,
          displayName: true,
          email: true,
          // Department (Plan 13 Task 2) is a per-user dimension — the receipt's DEPT_ID
          // resolves via its owner, not a field on Receipt itself.
          department: { select: { id: true, name: true, code: true } },
        },
      },
      category: { select: { id: true, name: true } },
      // owner.email is needed to compute the trip's owner-tagged label (tripLabel) — trips
      // are personal (Plan 22), so this cross-person finance surface must disambiguate
      // same-named trips from different owners. The API route that feeds the query screen
      // (/api/finance/receipts) maps this down to {id, label} before responding; the CSV
      // export route also renders the label (not the bare trip.name — same-named trips from
      // different owners would otherwise silently merge in a pivot).
      trip: { select: { id: true, name: true, startDate: true, createdAt: true, owner: { select: { email: true } } } },
      report: { select: { id: true, name: true, status: true } },
      // Entity (Plan 13 Task 2) — the Sage LOCATION_ID dimension, stamped per receipt.
      entity: { select: { id: true, name: true, code: true } },
      // Included for the CSV export's tax CAD / reclaimable CAD columns (Task 3); the
      // drill-down table doesn't need it but selecting it here avoids a second query.
      taxes: { select: { amount: true, homeAmount: true, reclaimable: true } },
    },
    orderBy: [{ purchaseDate: "desc" }, { createdAt: "desc" }],
    take: limit,
  });
}

// CAD amount for a single receipt: homeAmount when set (foreign-currency receipts convert
// at submit time), else the original total (already CAD). Exported for the export route.
export function receiptCadAmount(r: { homeAmount: Prisma.Decimal | null; total: Prisma.Decimal | null }): number {
  return round2(cadAmount(r));
}

// Sum of a receipt's tax lines in CAD (homeAmount when set, else the original amount),
// optionally restricted to reclaimable-only lines. Exported for the export route.
export function receiptTaxCadTotal(
  taxes: Array<{ amount: Prisma.Decimal; homeAmount: Prisma.Decimal | null; reclaimable: boolean }>,
  opts: { reclaimableOnly?: boolean } = {}
): number {
  let total = 0;
  for (const t of taxes) {
    if (opts.reclaimableOnly && !t.reclaimable) continue;
    total += taxCadAmount(t);
  }
  return round2(total);
}
