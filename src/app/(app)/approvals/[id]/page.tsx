import { notFound } from "next/navigation";
import { requireUser, canAccess } from "@/lib/authz";
import { getReportForUser } from "@/lib/reports";
import { canDecide, resolveApprovers } from "@/lib/approvals";
import { tripLabel } from "@/lib/trips";
import { formatMoney } from "@/lib/format";
import { db } from "@/lib/db";
import { readReceiptText } from "@/lib/receipt-files";
import { DecidePanel } from "@/components/DecidePanel";
import { RecategorizeControl } from "@/components/RecategorizeControl";

function receiptTotal(r: {
  total: { toString(): string } | null;
  currency: string | null;
  homeAmount: { toString(): string } | null;
}): string {
  if (r.homeAmount != null) return formatMoney(r.homeAmount.toString(), "CAD");
  if (r.total != null && r.currency) return formatMoney(r.total.toString(), r.currency);
  return "—";
}

const DECISION_BANNER_STYLES: Record<string, string> = {
  APPROVED: "bg-green-50 text-green-800",
  REJECTED: "bg-red-50 text-red-800",
  DRAFT: "bg-inset text-ink-2",
};

function DecisionBanner(props: {
  status: string;
  approverComment: string | null;
  decidedAt: Date | null;
  submittedAt: Date | null;
}) {
  return (
    <section className={`rounded-xl p-4 text-sm ${DECISION_BANNER_STYLES[props.status] ?? "bg-inset text-ink-2"}`}>
      <p className="font-medium">
        {props.status === "APPROVED" && "This report has been approved."}
        {props.status === "REJECTED" && "This report has been rejected."}
        {props.status === "DRAFT" &&
          (props.submittedAt === null
            ? "This report has not been submitted yet."
            : "This report was reopened and is back in draft.")}
      </p>
      {props.decidedAt && <p className="mt-1 text-xs opacity-80">Decided {props.decidedAt.toLocaleDateString("en-CA")}</p>}
      {props.approverComment && <p className="mt-2">{props.approverComment}</p>}
    </section>
  );
}

function AwaitingApprovalNote() {
  return (
    <section className="rounded-xl bg-inset p-4 text-sm text-ink-2">
      <p className="font-medium">Awaiting approval</p>
      <p className="mt-1 text-xs opacity-80">This report is waiting on its approver to decide.</p>
    </section>
  );
}

export default async function ApprovalDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireUser();
  // L1 (Plan 23 batch 5): section gate before anything else — an AUDITOR (who can still be a
  // resolved approver via getReportForUser's isSecondApprover/isDirectApprover grants, e.g.
  // if set as someone's manager) must not reach the approval detail page at all, even for a
  // report they'd otherwise have read access to.
  if (!canAccess(user.role, "approvals")) notFound();
  const { id } = await params;

  const report = await getReportForUser(user, id);
  if (!report) notFound();

  const userCanDecide = await canDecide(user, report);

  // Recategorize (Plan 11 Task 1): same authorization as reports/[id]/page.tsx — FINANCE/
  // ADMIN or the report's resolved approver, on an APPROVED report only. This page renders
  // its own receipt list (not <ReportDetail>), so the control is wired in directly below
  // rather than through that component. The owner check must come first and be explicit:
  // an owner who happens to be FINANCE with no manager (so they resolve as their own
  // report's "approver" via the FINANCE fallback) would otherwise slip through on role
  // alone — same no-self-approval precedent as canDecide/recategorizeReceipt.
  const isFinanceOrAdmin = user.role === "FINANCE" || user.role === "ADMIN";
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
  const reportExported = report.sageExportedAt != null;

  const total = report.receipts.reduce((sum, r) => sum + Number(r.homeAmount ?? r.total ?? 0), 0);

  // Grouped-by-trip receipt cards (Plan 22): same grouping contract as the owner's
  // reports/[id] page — group by tripId (not label, which can collide across email domains
  // while ids can't), label-asc, "No trip" last, heading omitted entirely (falling back to
  // one flat run of cards) when no receipt on the report is tripped at all.
  type ReceiptWithTrip = (typeof report.receipts)[number];
  const byTripId = new Map<string, { label: string; receipts: ReceiptWithTrip[] }>();
  const noTripReceipts: ReceiptWithTrip[] = [];
  for (const r of report.receipts) {
    if (r.tripId === null) {
      noTripReceipts.push(r);
    } else {
      const label = r.trip ? tripLabel(r.trip, r.trip.owner) : "";
      const group = byTripId.get(r.tripId);
      if (group) group.receipts.push(r);
      else byTripId.set(r.tripId, { label, receipts: [r] });
    }
  }
  const trippedGroups = [...byTripId.entries()]
    .sort((a, b) => a[1].label.localeCompare(b[1].label))
    .map(([tripId, g]) => ({ tripId, label: g.label, receipts: g.receipts }));
  const isGrouped = trippedGroups.length > 0;
  const receiptGroups: { tripId: string | null; label: string | null; receipts: ReceiptWithTrip[] }[] = isGrouped
    ? [...trippedGroups, ...(noTripReceipts.length > 0 ? [{ tripId: null, label: null, receipts: noTripReceipts }] : [])]
    : [{ tripId: null, label: null, receipts: report.receipts }];

  function groupSubtotal(receipts: ReceiptWithTrip[]): number {
    return receipts.reduce((sum, r) => sum + Number(r.homeAmount ?? r.total ?? 0), 0);
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{report.name}</h1>
        <p className="mt-1 text-sm text-ink-2">
          {report.owner.displayName} ({report.owner.email})
        </p>
        <p className="mt-1 text-sm text-ink-2">
          {formatMoney(total, "CAD")} · {report.receipts.length} receipt{report.receipts.length === 1 ? "" : "s"}
        </p>
        {report.submittedAt && (
          <p className="mt-1 text-xs text-ink-3">
            Submitted {new Date(report.submittedAt).toLocaleDateString("en-CA")}
          </p>
        )}
        {report.status === "SUBMITTED" && report.firstApprovedById && (
          <p className="mt-2 rounded-xl bg-brand-surface p-3 text-sm text-brand">
            First approved by {report.firstApprovedBy?.displayName ?? "an approver"} — awaiting second approval.
          </p>
        )}
      </div>

      {report.receipts.length === 0 ? (
        <p className="text-sm text-ink-3">No receipts on this report.</p>
      ) : (
        <div className="space-y-6">
          {receiptGroups.map((group) => (
            <div key={group.tripId ?? "no-trip"} className="space-y-4">
              {isGrouped && (
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-semibold text-ink-1">{group.label ?? "No trip"}</h2>
                  <span className="text-sm text-ink-2">{formatMoney(groupSubtotal(group.receipts), "CAD")}</span>
                </div>
              )}
              {group.receipts.map((r) => {
                const isPdf = r.imagePath.toLowerCase().endsWith(".pdf");
                const isTxt = r.imagePath.toLowerCase().endsWith(".txt");
                const txtContent = isTxt ? readReceiptText(r.imagePath) : null;
                const imageUrl = `/api/receipts/${r.id}/image`;
                const warnings = Array.isArray(r.taxWarnings) ? (r.taxWarnings as string[]) : [];

                return (
                  <section key={r.id} className="rounded-xl bg-card p-4 shadow-sm">
                    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                      <div>
                        {isTxt ? (
                          <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap rounded border border-line bg-inset p-3 text-xs text-ink-1">
                            {txtContent ?? "(receipt text unavailable)"}
                          </pre>
                        ) : isPdf ? (
                          <a
                            href={imageUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="text-sm font-medium text-brand-link hover:underline"
                          >
                            Open PDF
                          </a>
                        ) : (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={imageUrl} alt="Receipt" className="max-h-[60vh] w-full object-contain" />
                        )}
                      </div>

                      <div className="space-y-2 text-sm text-ink-2">
                        <p className="font-medium text-ink-1">{r.merchant ?? "Unknown merchant"}</p>
                        <p>{r.purchaseDate ? r.purchaseDate.toLocaleDateString("en-CA") : "—"}</p>
                        <p>{receiptTotal(r)}</p>
                        {r.tip != null && (
                          <p>
                            <span className="font-medium text-ink-1">Tip: </span>
                            {formatMoney(r.tip.toString(), r.currency ?? "CAD")}
                          </p>
                        )}
                        {canRecategorize ? (
                          <div>
                            <span className="font-medium text-ink-1">Category</span>
                            <RecategorizeControl
                              receiptId={r.id}
                              categoryId={r.categoryId}
                              categoryName={r.category?.name ?? null}
                              categories={categories}
                              reportExported={reportExported}
                            />
                          </div>
                        ) : (
                          r.category && <p>Category: {r.category.name}</p>
                        )}
                        <p>
                          <span className="font-medium text-ink-1">Reason: </span>
                          {r.reason && r.reason.trim() !== "" ? r.reason : <span className="text-status-danger">Missing</span>}
                        </p>

                        {warnings.length > 0 && (
                          <div className="rounded-lg bg-amber-50 p-2 text-xs text-amber-800">
                            <p className="font-medium">Tax warnings</p>
                            <ul className="mt-1 list-disc pl-4">
                              {warnings.map((w, i) => (
                                <li key={i}>{w}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {r.taxes.length > 0 && (
                          <div className="mt-2">
                            <p className="font-medium text-ink-1">Taxes</p>
                            <ul className="mt-1 space-y-1">
                              {r.taxes.map((t) => (
                                <li key={t.id} className="flex flex-wrap items-center gap-2">
                                  <span>{t.type}</span>
                                  <span>{formatMoney(t.amount.toString(), r.currency ?? "CAD")}</span>
                                  {t.registrationNumber && (
                                    <span className="text-ink-3">#{t.registrationNumber}</span>
                                  )}
                                  {t.reclaimable && (
                                    <span className="rounded-full bg-brand-surface px-2 py-0.5 text-xs font-medium text-brand">
                                      ITC
                                    </span>
                                  )}
                                  {t.inferred && (
                                    <span className="rounded-full bg-inset px-2 py-0.5 text-xs font-medium text-ink-2">
                                      Estimated
                                    </span>
                                  )}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    </div>
                  </section>
                );
              })}
            </div>
          ))}
        </div>
      )}

      {report.status === "SUBMITTED" ? (
        userCanDecide ? (
          <DecidePanel reportId={report.id} />
        ) : (
          <AwaitingApprovalNote />
        )
      ) : (
        <DecisionBanner
          status={report.status}
          approverComment={report.approverComment}
          decidedAt={report.decidedAt}
          submittedAt={report.submittedAt}
        />
      )}
    </div>
  );
}
