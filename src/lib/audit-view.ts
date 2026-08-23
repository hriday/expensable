// Read-only audit surface: a calendar-year view of DECIDED reports (APPROVED or REJECTED -
// a report is "decided" once decidedAt is stamped by decideReport in approvals.ts) for the
// AUDITOR role. Every shape here is deliberately built from scratch (not reused from
// reports.ts/person.ts's report rows) so it's easy to eyeball that no banking field can ever
// ride along - AUDITOR must never see BankingInfo/canAccessBanking-gated data anywhere.
import { Prisma, ReportStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { receiptCadAmount, itcByPeriod } from "@/lib/finance";
import { readReceiptText } from "@/lib/receipt-files";
import { redactAuditDetail } from "@/lib/redact";

const DECIDED_STATUSES: ReportStatus[] = [ReportStatus.APPROVED, ReportStatus.REJECTED];

export type AuditReportRow = {
  id: string;
  name: string;
  owner: { displayName: string; email: string };
  status: string;
  totalCad: string;
  receiptCount: number;
  decidedAt: string;
  approverName: string | null;
  sageExportedAt: string | null;
  paidAt: string | null;
  paidByName: string | null;
};

export type AuditYearView = {
  summary: {
    reportCount: number;
    byStatus: Record<string, number>;
    totalCad: string;
    itc: { gstHst: string; qst: string; total: string };
  };
  reports: AuditReportRow[];
};

const AUDIT_REPORT_SELECT = {
  id: true,
  name: true,
  status: true,
  decidedAt: true,
  sageExportedAt: true,
  paidAt: true,
  owner: { select: { displayName: true, email: true } },
  paidBy: { select: { displayName: true } },
  receipts: { select: { total: true, homeAmount: true } },
} satisfies Prisma.ExpenseReportSelect;

type AuditReportRaw = Prisma.ExpenseReportGetPayload<{ select: typeof AUDIT_REPORT_SELECT }>;

function reportTotalCad(report: { receipts: Array<{ total: Prisma.Decimal | null; homeAmount: Prisma.Decimal | null }> }): number {
  return report.receipts.reduce((sum, r) => sum + receiptCadAmount(r), 0);
}

// Who decided a report: derived from the most recent report.approve/report.reject/
// report.auto_approved AuditLog entry for it (ExpenseReport has no approver FK - only the
// decidedAt timestamp), so a report that was rejected, reopened, and later approved
// correctly reflects its current decision's actor rather than a stale earlier one.
// report.auto_approved (Plan 12) has actorId: null by design - the policy decided, not a
// person - so it renders as the fixed "Automatic (policy)" string rather than a blank
// (spec: audit surfaces show the approver as the policy, not a person).
async function approverNamesByReport(reportIds: string[]): Promise<Map<string, string>> {
  if (reportIds.length === 0) return new Map();
  const logs = await db.auditLog.findMany({
    where: {
      targetType: "ExpenseReport",
      targetId: { in: reportIds },
      action: { in: ["report.approve", "report.reject", "report.auto_approved"] },
    },
    select: { targetId: true, action: true, createdAt: true, actor: { select: { displayName: true } } },
    orderBy: { createdAt: "desc" },
  });
  const byReport = new Map<string, string>();
  for (const log of logs) {
    if (byReport.has(log.targetId)) continue;
    if (log.action === "report.auto_approved") byReport.set(log.targetId, "Automatic (policy)");
    else if (log.actor) byReport.set(log.targetId, log.actor.displayName);
  }
  return byReport;
}

function toRow(report: AuditReportRaw, approverName: string | null): AuditReportRow {
  return {
    id: report.id,
    name: report.name,
    owner: { displayName: report.owner.displayName, email: report.owner.email },
    status: report.status,
    totalCad: reportTotalCad(report).toFixed(2),
    receiptCount: report.receipts.length,
    // Safe to assert non-null: the query below only ever selects reports whose decidedAt
    // falls inside the requested year, so it can never be null here.
    decidedAt: report.decidedAt!.toISOString(),
    approverName,
    sageExportedAt: report.sageExportedAt ? report.sageExportedAt.toISOString() : null,
    paidAt: report.paidAt ? report.paidAt.toISOString() : null,
    paidByName: report.paidBy?.displayName ?? null,
  };
}

/**
 * The calendar-year audit view: every report DECIDED (decidedAt) within `year`, plus a
 * summary. `itc` reuses finance.ts's itcByPeriod (year-scoped, purchaseDate/createdAt-based
 * over SUBMITTED+APPROVED receipts) as-is, per Plan 8 Task 3's binding interface - it is
 * intentionally not re-derived from the decided-report set above, so it stays exactly
 * consistent with the same figure FINANCE sees on /finance/itc.
 */
export async function getAuditYear(year: number): Promise<AuditYearView> {
  const from = new Date(Date.UTC(year, 0, 1));
  const to = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999));

  const reports = await db.expenseReport.findMany({
    where: { status: { in: DECIDED_STATUSES }, decidedAt: { gte: from, lte: to } },
    select: AUDIT_REPORT_SELECT,
    orderBy: { decidedAt: "desc" },
  });

  const approverNames = await approverNamesByReport(reports.map((r) => r.id));
  const rows = reports.map((r) => toRow(r, approverNames.get(r.id) ?? null));

  const byStatus: Record<string, number> = {};
  for (const r of rows) byStatus[r.status] = (byStatus[r.status] ?? 0) + 1;
  const totalCad = rows.reduce((sum, r) => sum + Number(r.totalCad), 0);

  const quarters = await itcByPeriod(year);
  const gstHst = quarters.reduce((sum, q) => sum + q.gstHst, 0);
  const qst = quarters.reduce((sum, q) => sum + q.qst, 0);
  const itcTotal = quarters.reduce((sum, q) => sum + q.total, 0);

  return {
    summary: {
      reportCount: rows.length,
      byStatus,
      totalCad: totalCad.toFixed(2),
      itc: { gstHst: gstHst.toFixed(2), qst: qst.toFixed(2), total: itcTotal.toFixed(2) },
    },
    reports: rows,
  };
}

// Bounded, simple year picker source: every year from the earliest decided report's
// decidedAt through the current year (in either order - a decidedAt after "now" can't
// happen from real approvals/rejections, which always stamp the current time, but is
// tolerated defensively rather than silently dropped). A company with no decided reports
// yet just gets the current year (nothing to pick, but the picker always has at least one
// option).
export async function getAuditYearOptions(): Promise<number[]> {
  const currentYear = new Date().getUTCFullYear();
  const agg = await db.expenseReport.aggregate({
    where: { status: { in: DECIDED_STATUSES } },
    _min: { decidedAt: true },
  });
  const minDecidedYear = agg._min.decidedAt ? agg._min.decidedAt.getUTCFullYear() : currentYear;
  const highYear = Math.max(minDecidedYear, currentYear);
  const lowYear = Math.min(minDecidedYear, currentYear);
  const years: number[] = [];
  for (let y = highYear; y >= lowYear; y--) years.push(y);
  return years;
}

export type AuditReceiptDetail = {
  id: string;
  merchant: string | null;
  merchantNormalized: string | null;
  purchaseDate: string | null;
  jurisdiction: string | null;
  currency: string | null;
  total: string | null;
  homeAmount: string | null;
  fxRate: string | null;
  fxRateDate: string | null;
  fxProvider: string | null;
  fxManual: boolean;
  reason: string | null;
  scanStatus: string;
  scanError: string | null;
  categoryName: string | null;
  imageUrl: string;
  // Plan 16 Task 2 fix round (Minor 2): isTxt is extension-derived (same signal the other two
  // .txt-rendering surfaces — receipts/[id]/page.tsx, approvals/[id]/page.tsx — use), kept
  // separate from bodyText so a missing/unreadable .txt file on disk still renders as a
  // "(receipt text unavailable)" message rather than silently falling back to the generic
  // <img> branch (which would 404 - there's no image for a .txt receipt). bodyText is
  // deliberately the only thing ever sent to the client - the raw imagePath itself is never
  // exposed, same privacy posture as imageUrl (a route, not a path) above.
  isTxt: boolean;
  bodyText: string | null;
  taxes: Array<{
    id: string;
    type: string;
    amount: string;
    homeAmount: string | null;
    rate: string | null;
    reclaimable: boolean;
    // Plan 16 Task 4: true when this row was back-computed from the total + jurisdiction's
    // rate table rather than read off the receipt itself.
    inferred: boolean;
    registrationNumber: string | null;
  }>;
};

export type AuditLogEntry = {
  action: string;
  actorName: string | null;
  createdAt: string;
  detail: Prisma.JsonValue;
};

export type AuditReportDetail = {
  id: string;
  name: string;
  status: string;
  owner: { displayName: string; email: string };
  submittedAt: string | null;
  decidedAt: string | null;
  approverComment: string | null;
  sageExportedAt: string | null;
  paidAt: string | null;
  paidByName: string | null;
  totalCad: string;
  receipts: AuditReceiptDetail[];
  auditLog: AuditLogEntry[];
};

/**
 * Full read-only detail for one decided report: every scan field + taxes + a receipt image
 * URL for each receipt, and the report's AuditLog history. Returns null for a report that
 * isn't (yet, or no longer) decided - DRAFT/SUBMITTED reports are in-progress employee work,
 * out of scope for the audit trail - and for an unknown id (existence-hiding, same 404
 * contract as getPersonOverview). NO banking data anywhere: BankingInfo is never queried or
 * joined here.
 *
 * The AuditLog history includes both ExpenseReport-targeted rows (report.approve/reject,
 * report.paid/unpaid, etc.) and Receipt-targeted rows for this report's own receipts
 * (fx.manual_override, receipt.edit, receipt.recategorize, notification.failed) - without
 * the latter, e.g. a post-decision recategorize (Plan 11) would silently change what
 * category the page shows with no record of it ever having happened. Every Receipt-targeted
 * AuditLog action in this codebase is scan/fx/edit/recategorize/notification-failure - never
 * banking (BankingInfo audit rows are always targetType "BankingInfo", never "Receipt" -
 * verified by grep across src/lib and src/jobs) - so widening to Receipt rows here can't
 * leak banking data into the audit trail.
 */
export async function getAuditReportDetail(reportId: string): Promise<AuditReportDetail | null> {
  const report = await db.expenseReport.findUnique({
    where: { id: reportId },
    select: {
      id: true,
      name: true,
      status: true,
      submittedAt: true,
      decidedAt: true,
      approverComment: true,
      sageExportedAt: true,
      paidAt: true,
      owner: { select: { displayName: true, email: true } },
      paidBy: { select: { displayName: true } },
      receipts: {
        select: {
          id: true,
          merchant: true,
          merchantNormalized: true,
          purchaseDate: true,
          jurisdiction: true,
          currency: true,
          total: true,
          homeAmount: true,
          fxRate: true,
          fxRateDate: true,
          fxProvider: true,
          fxManual: true,
          reason: true,
          scanStatus: true,
          scanError: true,
          imagePath: true,
          category: { select: { name: true } },
          taxes: {
            select: { id: true, type: true, amount: true, homeAmount: true, rate: true, reclaimable: true, inferred: true, registrationNumber: true },
          },
        },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!report) return null;
  if (report.status !== ReportStatus.APPROVED && report.status !== ReportStatus.REJECTED) return null;

  const receiptIds = report.receipts.map((r) => r.id);
  const logs = await db.auditLog.findMany({
    where: {
      OR: [
        { targetType: "ExpenseReport", targetId: reportId },
        { targetType: "Receipt", targetId: { in: receiptIds } },
      ],
    },
    select: { action: true, createdAt: true, detail: true, actor: { select: { displayName: true } } },
    orderBy: { createdAt: "asc" },
  });

  return {
    id: report.id,
    name: report.name,
    status: report.status,
    owner: { displayName: report.owner.displayName, email: report.owner.email },
    submittedAt: report.submittedAt ? report.submittedAt.toISOString() : null,
    decidedAt: report.decidedAt ? report.decidedAt.toISOString() : null,
    approverComment: report.approverComment,
    sageExportedAt: report.sageExportedAt ? report.sageExportedAt.toISOString() : null,
    paidAt: report.paidAt ? report.paidAt.toISOString() : null,
    paidByName: report.paidBy?.displayName ?? null,
    totalCad: reportTotalCad(report).toFixed(2),
    receipts: report.receipts.map((r) => ({
      id: r.id,
      merchant: r.merchant,
      merchantNormalized: r.merchantNormalized,
      purchaseDate: r.purchaseDate ? r.purchaseDate.toISOString() : null,
      jurisdiction: r.jurisdiction,
      currency: r.currency,
      total: r.total != null ? r.total.toString() : null,
      homeAmount: r.homeAmount != null ? r.homeAmount.toString() : null,
      fxRate: r.fxRate != null ? r.fxRate.toString() : null,
      fxRateDate: r.fxRateDate ? r.fxRateDate.toISOString() : null,
      fxProvider: r.fxProvider,
      fxManual: r.fxManual,
      reason: r.reason,
      scanStatus: r.scanStatus,
      scanError: r.scanError,
      categoryName: r.category?.name ?? null,
      imageUrl: `/api/receipts/${r.id}/image`,
      isTxt: r.imagePath.toLowerCase().endsWith(".txt"),
      bodyText: r.imagePath.toLowerCase().endsWith(".txt") ? readReceiptText(r.imagePath) : null,
      taxes: r.taxes.map((t) => ({
        id: t.id,
        type: t.type,
        amount: t.amount.toString(),
        homeAmount: t.homeAmount != null ? t.homeAmount.toString() : null,
        rate: t.rate != null ? t.rate.toString() : null,
        reclaimable: t.reclaimable,
        inferred: t.inferred,
        registrationNumber: t.registrationNumber,
      })),
    })),
    auditLog: logs.map((l) => ({
      action: l.action,
      actorName: l.actor?.displayName ?? null,
      createdAt: l.createdAt.toISOString(),
      // M6: mask PII / strip provider error bodies before the AUDITOR sees this detail.
      detail: redactAuditDetail(l.action, l.detail) as Prisma.JsonValue,
    })),
  };
}
