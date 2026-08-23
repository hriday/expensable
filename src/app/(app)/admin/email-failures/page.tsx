import { requireRole } from "@/lib/authz";
import { db } from "@/lib/db";

type FailureDetail = { to?: string[]; subject?: string; error?: string };

export default async function EmailFailuresPage() {
  await requireRole("ADMIN");

  const logs = await db.auditLog.findMany({
    where: { action: "email.failed" },
    orderBy: { createdAt: "desc" },
  });

  return (
    <div>
      <h1 className="mb-4 text-2xl font-semibold">Email failures</h1>
      {logs.length === 0 ? (
        <p className="text-sm text-ink-3">No email failures recorded.</p>
      ) : (
        <div className="space-y-3">
          {logs.map((log) => {
            const detail = (log.detail ?? {}) as FailureDetail;
            return (
              <div key={log.id} className="rounded-xl bg-card p-4 shadow-sm">
                <p className="text-xs text-ink-3">{log.createdAt.toLocaleString("en-CA")}</p>
                <p className="mt-1 text-sm text-ink-1">
                  To: {Array.isArray(detail.to) && detail.to.length > 0 ? detail.to.join(", ") : "—"}
                </p>
                <p className="mt-1 text-sm text-ink-1">Subject: {detail.subject || "—"}</p>
                <p className="mt-1 text-sm text-status-danger">{detail.error || "unknown error"}</p>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
