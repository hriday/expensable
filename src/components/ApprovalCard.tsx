import Link from "next/link";
import { formatMoney } from "@/lib/format";

export type ApprovalCardData = {
  id: string;
  name: string;
  total: number;
  receiptCount: number;
  submittedAt: string | null;
  owner: { displayName: string; email: string };
  // Plan 12 (configurable approval rules): true only for a FINANCE viewer's rows that are
  // in their queue because of the escalation rule — see listPendingApprovals. Always false
  // for a manager's own list, so the marker below never appears there.
  escalated?: boolean;
  // Plan 14 (dual approval): true once this report's first approval has been recorded — it's
  // still SUBMITTED, awaiting a second, distinct approval (see listPendingApprovals).
  pendingSecond?: boolean;
};

function daysWaiting(submittedAt: string): number {
  return Math.floor((Date.now() - new Date(submittedAt).getTime()) / (24 * 60 * 60 * 1000));
}

export function ApprovalCard({ report }: { report: ApprovalCardData }) {
  return (
    <Link
      href={`/approvals/${report.id}`}
      className="block rounded-xl bg-card p-4 shadow-sm transition-shadow hover:shadow-md"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium text-ink-1">{report.name}</span>
        <span className="text-sm font-medium text-ink-1">{formatMoney(report.total, "CAD")}</span>
      </div>
      <div className="mt-2 flex items-center justify-between text-sm text-ink-2">
        <span>
          {report.owner.displayName} ({report.owner.email})
        </span>
        <span>
          {report.receiptCount} receipt{report.receiptCount === 1 ? "" : "s"}
        </span>
      </div>
      <div className="mt-1 flex items-center justify-between gap-2">
        {report.submittedAt ? (
          <p className="text-xs text-ink-3">
            Submitted {new Date(report.submittedAt).toLocaleDateString("en-CA")}
          </p>
        ) : (
          <span />
        )}
        <div className="flex items-center gap-2">
          {report.pendingSecond && (
            <span className="rounded-full bg-brand-surface px-2 py-0.5 text-xs font-medium text-brand">
              awaiting 2nd approval
            </span>
          )}
          {report.escalated && report.submittedAt && (
            <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300">
              waiting {daysWaiting(report.submittedAt)}d
            </span>
          )}
        </div>
      </div>
    </Link>
  );
}
