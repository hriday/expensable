import { notFound } from "next/navigation";
import { requireUser } from "@/lib/authz";
import { db } from "@/lib/db";
import { canAccessReceipt, canAccessReceiptAsAuditor, readReceiptText } from "@/lib/receipt-files";
import { listTrips } from "@/lib/trips";
import { ReceiptEditor, ReceiptEditorData } from "@/components/ReceiptEditor";

export default async function ReceiptDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const { id } = await params;

  const receipt = await db.receipt.findUnique({
    where: { id },
    include: { lineItems: true, taxes: true },
  });

  if (!receipt) notFound();

  const allowed = canAccessReceipt(receipt.ownerId, user) || (await canAccessReceiptAsAuditor(user, receipt));
  if (!allowed) notFound();

  // Plan 15 Task 1: delete is owner-only (unlike view/edit above, which also grants
  // FINANCE/ADMIN) and only while the receipt is unfiled — a filed receipt must be removed
  // from its report first (ReportDetail's existing "Remove" control), so a report's totals
  // never change out from under it via this path.
  const canDelete = receipt.ownerId === user.id && receipt.reportId === null;

  const [categories, trips] = await Promise.all([
    db.category.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    // The picker must be the VIEWER's own trips — a FINANCE/auditor viewer editing someone
    // else's receipt must not receive the receipt owner's trip list (updateReceipt's guard
    // separately enforces that whatever gets picked still resolves against receipt.ownerId).
    listTrips(user.id),
  ]);

  const isPdf = receipt.imagePath.toLowerCase().endsWith(".pdf");
  // Plan 16 Task 2: an email-body receipt (source EMAIL, no attachment) is stored as `.txt`
  // — rendered as scrollable preformatted text rather than an <img>/PDF link. Read directly
  // server-side (this page already has the raw imagePath) rather than round-tripping
  // through the image route client-side.
  const isTxt = receipt.imagePath.toLowerCase().endsWith(".txt");
  const txtContent = isTxt ? readReceiptText(receipt.imagePath) : null;
  const imageUrl = `/api/receipts/${receipt.id}/image`;

  const editorData: ReceiptEditorData = {
    id: receipt.id,
    reportId: receipt.reportId,
    scanStatus: receipt.scanStatus,
    scanError: receipt.scanError,
    merchant: receipt.merchant,
    merchantNormalized: receipt.merchantNormalized,
    purchaseDate: receipt.purchaseDate ? receipt.purchaseDate.toISOString() : null,
    jurisdiction: receipt.jurisdiction,
    currency: receipt.currency,
    total: receipt.total != null ? receipt.total.toString() : null,
    tip: receipt.tip != null ? receipt.tip.toString() : null,
    reason: receipt.reason,
    categoryId: receipt.categoryId,
    tripId: receipt.tripId,
    fxRate: receipt.fxRate != null ? receipt.fxRate.toString() : null,
    fxProvider: receipt.fxProvider,
    fxManual: receipt.fxManual,
    homeAmount: receipt.homeAmount != null ? receipt.homeAmount.toString() : null,
    taxWarnings: Array.isArray(receipt.taxWarnings) ? (receipt.taxWarnings as string[]) : null,
    lineItems: receipt.lineItems.map((li) => ({
      id: li.id,
      description: li.description,
      quantity: li.quantity.toString(),
      amount: li.amount.toString(),
      categoryId: li.categoryId,
    })),
    taxes: receipt.taxes.map((t) => ({
      id: t.id,
      type: t.type,
      amount: t.amount.toString(),
      rate: t.rate != null ? t.rate.toString() : null,
      registrationNumber: t.registrationNumber,
      reclaimable: t.reclaimable,
      inferred: t.inferred,
    })),
  };

  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Receipt</h1>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <div className="rounded-xl bg-card p-4 shadow-sm">
          {isTxt ? (
            <pre className="max-h-[80vh] overflow-auto whitespace-pre-wrap rounded border border-line bg-inset p-3 text-xs text-ink-1">
              {txtContent ?? "(receipt text unavailable)"}
            </pre>
          ) : isPdf ? (
            <a href={imageUrl} target="_blank" rel="noreferrer" className="text-sm font-medium text-brand-link hover:underline">
              Open PDF
            </a>
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={imageUrl} alt="Receipt" className="max-h-[80vh] w-full object-contain" />
          )}
        </div>
        <ReceiptEditor
          receipt={editorData}
          categories={categories}
          trips={trips.map((t) => ({ id: t.id, label: t.label, active: t.active }))}
          canDelete={canDelete}
        />
      </div>
    </div>
  );
}
