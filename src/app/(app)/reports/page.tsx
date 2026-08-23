import Link from "next/link";
import { requireUser } from "@/lib/authz";
import { listMyReports } from "@/lib/reports";
import { formatMoney } from "@/lib/format";
import { NewReportButton } from "@/components/NewReportButton";

const STATUS_STYLES: Record<string, string> = {
  DRAFT: "bg-inset text-ink-2",
  SUBMITTED: "bg-blue-100 text-blue-800",
  APPROVED: "bg-green-100 text-green-800",
  REJECTED: "bg-red-100 text-red-800",
};

export default async function ReportsPage() {
  const user = await requireUser();
  const reports = await listMyReports(user.id);

  return (
    <div>
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Reports</h1>
        <NewReportButton />
      </div>

      <div className="mt-6">
        {reports.length === 0 ? (
          <p className="text-sm text-ink-3">No reports yet.</p>
        ) : (
          <div className="space-y-3">
            {reports.map((r) => (
              <Link
                key={r.id}
                href={`/reports/${r.id}`}
                className="block rounded-xl bg-card p-4 shadow-sm transition-shadow hover:shadow-md"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-medium text-ink-1">{r.name}</span>
                  <span
                    className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[r.status] ?? "bg-inset text-ink-2"}`}
                  >
                    {r.status}
                  </span>
                </div>
                <div className="mt-2 flex items-center justify-between text-sm text-ink-2">
                  <span>
                    {r.receiptCount} receipt{r.receiptCount === 1 ? "" : "s"}
                  </span>
                  <span>{formatMoney(r.total, "CAD")}</span>
                </div>
                {r.submittedAt && (
                  <p className="mt-1 text-xs text-ink-3">
                    Submitted {new Date(r.submittedAt).toLocaleDateString("en-CA")}
                  </p>
                )}
              </Link>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
