"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";

type Decision = "APPROVED" | "REJECTED";

export function DecidePanel({ reportId }: { reportId: string }) {
  const router = useRouter();
  const [comment, setComment] = useState("");
  const [showReject, setShowReject] = useState(false);
  const [submitting, setSubmitting] = useState<Decision | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function decide(decision: Decision) {
    setSubmitting(decision);
    setError(null);
    try {
      const body: { decision: Decision; comment?: string } = { decision };
      if (decision === "REJECTED") body.comment = comment.trim();

      const res = await fetch(`/api/reports/${reportId}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "could not record decision");
        return;
      }
      // Plan 14 (dual approval) fix round 1: an "Approve" click that only recorded the
      // FIRST of two required approvals leaves the report SUBMITTED (see decideReport in
      // src/lib/approvals.ts) rather than flipping it to APPROVED — reject always flips
      // outright at either stage, so this check only ever applies to the approve path.
      // Route to a distinct banner instead of reusing "APPROVED" so the approvals list
      // doesn't claim the report is fully decided when it's still awaiting a second,
      // distinct approval.
      const pendingSecond = decision === "APPROVED" && data.report?.status === "SUBMITTED";
      router.push(`/approvals?decided=${pendingSecond ? "FIRST_APPROVED" : decision}`);
    } catch {
      setError("could not record decision — check your connection");
    } finally {
      setSubmitting(null);
    }
  }

  return (
    <section className="rounded-xl bg-card p-4 shadow-sm">
      <h2 className="text-sm font-semibold text-ink-1">Decision</h2>
      {error && <p className="mt-2 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={submitting !== null}
          onClick={() => decide("APPROVED")}
          className="rounded bg-brand px-4 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
        >
          {submitting === "APPROVED" ? "Approving…" : "Approve"}
        </button>
        <button
          type="button"
          disabled={submitting !== null}
          onClick={() => setShowReject((s) => !s)}
          className="rounded px-4 py-2 text-sm font-medium text-status-danger hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
        >
          Reject
        </button>
      </div>

      {showReject && (
        <div className="mt-3">
          <label className="block text-sm text-ink-2">
            Reason for rejection
            <textarea
              className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
              rows={3}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              placeholder="Required — explain what needs to change"
            />
          </label>
          <button
            type="button"
            disabled={submitting !== null || comment.trim() === ""}
            onClick={() => decide("REJECTED")}
            className="mt-2 rounded bg-red-600 px-4 py-2 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
          >
            {submitting === "REJECTED" ? "Rejecting…" : "Confirm reject"}
          </button>
        </div>
      )}
    </section>
  );
}
