import { notFound } from "next/navigation";
import { requireUser, canAccess } from "@/lib/authz";
import { listPendingApprovals } from "@/lib/approvals";
import { ApprovalCard } from "@/components/ApprovalCard";

const DECIDED_NOTES: Record<string, string> = {
  APPROVED: "Report approved.",
  REJECTED: "Report rejected.",
  // Plan 14 (dual approval) fix round 1: a distinct outcome from "APPROVED" — the report
  // is still SUBMITTED, awaiting a second, distinct approval (see DecidePanel.tsx).
  FIRST_APPROVED: "First approval recorded — awaiting second approval.",
};

export default async function ApprovalsPage({
  searchParams,
}: {
  searchParams: Promise<{ decided?: string }>;
}) {
  const user = await requireUser();
  // L1 (Plan 23 batch 5): only session-presence was checked before — an AUDITOR (or any
  // future role outside SECTION_ROLES.approvals) could load this page directly by URL even
  // though the nav never links to it for them.
  if (!canAccess(user.role, "approvals")) notFound();
  const { decided } = await searchParams;
  const reports = await listPendingApprovals(user);

  return (
    <div>
      <h1 className="text-2xl font-semibold">Approvals</h1>

      {decided && (
        <p className="mt-4 rounded-xl bg-green-50 p-3 text-sm text-green-800">
          {DECIDED_NOTES[decided] ?? "Decision recorded."}
        </p>
      )}

      <div className="mt-6">
        {reports.length === 0 ? (
          <p className="text-sm text-ink-3">Nothing pending your approval.</p>
        ) : (
          <div className="space-y-3">
            {reports.map((r) => (
              <ApprovalCard
                key={r.id}
                report={{
                  id: r.id,
                  name: r.name,
                  total: r.total,
                  receiptCount: r.receiptCount,
                  submittedAt: r.submittedAt ? r.submittedAt.toISOString() : null,
                  owner: { displayName: r.owner.displayName, email: r.owner.email },
                  // escalated is always false for a manager's list (see listPendingApprovals) —
                  // only a FINANCE viewer's escalated rows carry a "waiting Nd" marker.
                  escalated: r.escalated,
                  pendingSecond: r.pendingSecond,
                }}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
