import { notFound } from "next/navigation";
import { requireUser } from "@/lib/authz";
import { getReportForUser } from "@/lib/reports";
import { resolveApprovers } from "@/lib/approvals";
import { listTrips, tripLabel } from "@/lib/trips";
import { listEntities } from "@/lib/dimensions";
import { db } from "@/lib/db";
import { ReportDetail, ReportDetailData } from "@/components/ReportDetail";

export default async function ReportDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  const { id } = await params;

  const report = await getReportForUser(user, id);
  if (!report) notFound();

  // An approver/finance/admin viewer must NOT receive the owner's trip list — the builder
  // (trip-tagging UI) is only meaningful, and only rendered, for the report's own owner.
  const ownTrips = report.ownerId === user.id ? await listTrips(user.id) : [];

  // The receipt detail page (and its API route) only grant access to the receipt's
  // owner or FINANCE/ADMIN — a manager viewing this report as its approver isn't
  // covered by that check, so their receipt links would 404. Only render receipt
  // links when the viewer can actually open them.
  const canOpenReceipts = report.ownerId === user.id || user.role === "FINANCE" || user.role === "ADMIN";
  // paidAt/paidBy are finance-facing (who marked a report paid, and when) — only surface
  // them to FINANCE/ADMIN viewers, not to the report's own owner or an approving manager.
  const isFinanceOrAdmin = user.role === "FINANCE" || user.role === "ADMIN";

  // Recategorize (Plan 11 Task 1): FINANCE/ADMIN or the report's resolved approver, on an
  // APPROVED report only — mirrors recategorizeReceipt's own authorization so the control
  // never renders for someone the API would reject anyway. The owner check must come first
  // and be explicit: an owner who happens to be FINANCE with no manager (so they resolve as
  // their own report's "approver" via the FINANCE fallback) would otherwise slip through on
  // role alone — same no-self-approval precedent as canDecide/recategorizeReceipt.
  let canRecategorize = false;
  if (report.status === "APPROVED" && report.ownerId !== user.id) {
    if (isFinanceOrAdmin) {
      canRecategorize = true;
    } else {
      const approvers = await resolveApprovers(report.ownerId);
      canRecategorize = approvers.some((approver) => approver.id === user.id);
    }
  }
  const categories = canRecategorize
    ? await db.category.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } })
    : [];

  // Entity reassignment (Plan 13 Task 2): FINANCE/ADMIN, not the report's own owner. No
  // approver exception (unlike canRecategorize above) and no status gate — entity is a
  // finance-only dimension with no approval workflow, mirroring reassignReceiptEntity's own
  // authorization exactly (see src/lib/reassign-entity.ts).
  const canReassignEntity = isFinanceOrAdmin && report.ownerId !== user.id;
  const entities = canReassignEntity
    ? (await listEntities()).filter((e) => e.active).map((e) => ({ id: e.id, name: e.name, code: e.code }))
    : [];

  const data: ReportDetailData = {
    id: report.id,
    name: report.name,
    status: report.status,
    submittedAt: report.submittedAt ? report.submittedAt.toISOString() : null,
    decidedAt: report.decidedAt ? report.decidedAt.toISOString() : null,
    approverComment: report.approverComment,
    ownerId: report.ownerId,
    owner: { displayName: report.owner.displayName, email: report.owner.email },
    paidAt: isFinanceOrAdmin && report.paidAt ? report.paidAt.toISOString() : null,
    paidByName: isFinanceOrAdmin ? (report.paidBy?.displayName ?? null) : null,
    postExport: report.sageExportedAt != null,
    // Dual approval (Plan 14 Task 2): visible to owner + approver views alike — no
    // finance/admin gate, unlike paidAt/paidByName above.
    firstApprovedByName: report.firstApprovedBy?.displayName ?? null,
    pendingSecond: report.status === "SUBMITTED" && report.firstApprovedById != null,
    receipts: report.receipts.map((r) => ({
      id: r.id,
      merchant: r.merchant,
      merchantNormalized: r.merchantNormalized,
      purchaseDate: r.purchaseDate ? r.purchaseDate.toISOString() : null,
      total: r.total != null ? r.total.toString() : null,
      currency: r.currency,
      homeAmount: r.homeAmount != null ? r.homeAmount.toString() : null,
      reason: r.reason,
      categoryId: r.categoryId,
      categoryName: r.category?.name ?? null,
      entityId: r.entityId,
      entityName: r.entity.name,
      tripId: r.tripId,
      tripLabel: r.trip ? tripLabel(r.trip, r.trip.owner) : null,
    })),
  };

  return (
    <ReportDetail
      report={data}
      trips={ownTrips.map((t) => ({ id: t.id, label: t.label, active: t.active }))}
      currentUserId={user.id}
      canOpenReceipts={canOpenReceipts}
      canRecategorize={canRecategorize}
      categories={categories}
      canReassignEntity={canReassignEntity}
      entities={entities}
    />
  );
}
