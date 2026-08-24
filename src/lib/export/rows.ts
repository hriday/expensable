// Shared report -> receipt row loader every export adapter (Sage, QuickBooks, Xero,
// NetSuite, the generic CSV target) builds its output from — one ExportRow per receipt, on
// APPROVED reports only. Reuses the same joins src/lib/sage.ts's buildSageExportOnce already
// queries (entity.code, category.glCode, owner.displayName + department.code, tax rows) and
// the same CAD/tax math src/lib/finance.ts already exposes (receiptCadAmount,
// receiptTaxCadTotal), so every adapter sees identical numbers for identical receipts.
//
// Adapters group/reshape these rows however their target format needs (Sage's, for
// instance, still applies its own BILL_NO assignment, net-of-tax AMOUNT, and validation on
// top — this loader only reads, it never writes or validates business rules).
import { Prisma, ReportStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { receiptCadAmount, receiptTaxCadTotal } from "@/lib/finance";

export interface ExportRow {
  reportId: string;
  reportName: string;
  reportTotalCad: number;
  exportedAt: Date | null;
  billNo: string | null;
  date: Date;
  merchant: string | null;
  glCode: string | null;
  category: string | null;
  amount: number;
  currency: string;
  cadAmount: number;
  taxCad: number;
  reclaimableCad: number;
  jurisdiction: string | null;
  entityCode: string;
  department: string | null;
  owner: string;
  reason: string | null;
}

type Client = Prisma.TransactionClient | typeof db;

/**
 * Loads one ExportRow per receipt across every APPROVED report in `reportIds` (reports that
 * don't exist, or aren't APPROVED, are silently absent from the result — this loader doesn't
 * throw/validate; callers that need "every id must resolve to an approved report" behavior
 * enforce that themselves, the way buildSageExportOnce already does before its own query).
 *
 * Accepts an optional Prisma client (`tx`) so a caller running inside its own
 * db.$transaction can read within that same transaction — same convention as
 * getSettings/setSettingTx in src/lib/settings.ts.
 */
export async function loadExportRows(reportIds: string[], tx: Client = db): Promise<ExportRow[]> {
  if (reportIds.length === 0) return [];

  const reports = await tx.expenseReport.findMany({
    where: { id: { in: reportIds }, status: ReportStatus.APPROVED },
    include: {
      receipts: {
        include: {
          category: true,
          entity: true,
          owner: { include: { department: true } },
          taxes: { select: { amount: true, homeAmount: true, reclaimable: true } },
        },
        orderBy: { createdAt: "asc" },
      },
    },
  });

  const rows: ExportRow[] = [];
  for (const report of reports) {
    const reportTotalCad = report.receipts.reduce((sum, r) => sum + receiptCadAmount(r), 0);
    for (const receipt of report.receipts) {
      rows.push({
        reportId: report.id,
        reportName: report.name,
        reportTotalCad,
        exportedAt: report.exportedAt,
        billNo: report.sageBillNo,
        date: receipt.purchaseDate ?? receipt.createdAt,
        merchant: receipt.merchant,
        glCode: receipt.category?.glCode ?? null,
        category: receipt.category?.name ?? null,
        amount: receipt.total ? Number(receipt.total) : 0,
        currency: receipt.currency ?? "CAD",
        cadAmount: receiptCadAmount(receipt),
        taxCad: receiptTaxCadTotal(receipt.taxes),
        reclaimableCad: receiptTaxCadTotal(receipt.taxes, { reclaimableOnly: true }),
        jurisdiction: receipt.jurisdiction,
        entityCode: receipt.entity.code,
        department: receipt.owner.department?.code ?? null,
        owner: receipt.owner.displayName,
        reason: receipt.reason,
      });
    }
  }
  return rows;
}
