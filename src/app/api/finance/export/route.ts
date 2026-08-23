import { NextRequest, NextResponse } from "next/server";
import { listReceiptsForFinance, receiptCadAmount, receiptTaxCadTotal } from "@/lib/finance";
import { parseFinanceFilters } from "@/lib/finance-query";
import { toCsv, type CsvColumn } from "@/lib/csv";
import { tripLabel } from "@/lib/trip-label";
import { requireRoleOr403 } from "@/lib/api-route";

const COLUMNS: CsvColumn[] = [
  { key: "date", label: "Date" },
  { key: "owner", label: "Owner" },
  { key: "merchant", label: "Merchant" },
  { key: "category", label: "Category" },
  { key: "trip", label: "Trip" },
  { key: "reason", label: "Reason" },
  { key: "currency", label: "Currency" },
  { key: "amount", label: "Amount" },
  { key: "cadAmount", label: "CAD Amount" },
  { key: "taxCad", label: "Tax CAD" },
  { key: "reclaimableCad", label: "Reclaimable CAD" },
  { key: "jurisdiction", label: "Jurisdiction" },
  { key: "report", label: "Report" },
  { key: "status", label: "Status" },
  { key: "entity", label: "Entity" },
  { key: "department", label: "Department" },
];

export async function GET(req: NextRequest) {
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const parsed = parseFinanceFilters(req.nextUrl.searchParams);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  // Deliberately unbounded (no `limit` passed): the CSV must contain every matching receipt,
  // not just the query screen's 500-row cap, or its sum would silently disagree with the
  // dashboard's unbounded aggregates.
  const receipts = await listReceiptsForFinance(parsed.filters);

  const rows = receipts.map((r) => {
    const effectiveDate = r.purchaseDate ?? r.createdAt;
    return {
      date: effectiveDate.toISOString().slice(0, 10),
      owner: r.owner.displayName,
      merchant: r.merchantNormalized ?? r.merchant ?? "Unknown",
      category: r.category?.name ?? "Uncategorized",
      // Trip names are only unique per owner since Plan 22 — the bare name would silently
      // merge different people's same-named trips in a finance pivot, so this must use the
      // owner-tagged label like every other trip-facing surface.
      trip: r.trip ? tripLabel(r.trip, r.trip.owner) : "",
      reason: r.reason ?? "",
      currency: r.currency ?? "CAD",
      amount: r.total ? Number(r.total).toFixed(2) : "0.00",
      cadAmount: receiptCadAmount(r).toFixed(2),
      taxCad: receiptTaxCadTotal(r.taxes).toFixed(2),
      reclaimableCad: receiptTaxCadTotal(r.taxes, { reclaimableOnly: true }).toFixed(2),
      jurisdiction: r.jurisdiction ?? "",
      report: r.report?.name ?? "",
      status: r.report?.status ?? "",
      entity: r.entity.name,
      department: r.owner.department?.name ?? "",
    };
  });

  const csv = toCsv(rows, COLUMNS);
  const filename = `finance-export-${new Date().toISOString().slice(0, 10)}.csv`;

  return new NextResponse(csv, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
    },
  });
}
