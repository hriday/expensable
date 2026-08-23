import Link from "next/link";
import { formatMoney } from "@/lib/format";
import type { AuditReportDetail } from "@/lib/audit-view";

const STATUS_STYLES: Record<string, string> = {
  APPROVED: "bg-green-100 text-green-800",
  REJECTED: "bg-red-100 text-red-800",
};

function fmtDateTime(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString("en-CA") : "—";
}

function rowTotal(r: { total: string | null; currency: string | null; homeAmount: string | null }): string {
  if (r.homeAmount != null) return formatMoney(r.homeAmount, "CAD");
  if (r.total != null && r.currency) return formatMoney(r.total, r.currency);
  return "—";
}

// Fully read-only: no forms, no fetch, no mutating actions anywhere in this component - it
// only ever renders what the server component (src/app/(app)/audit/[id]/page.tsx) passed in.
export function AuditReportDetailView({ report }: { report: AuditReportDetail }) {
  return (
    <div className="space-y-6">
      <div>
        <Link href="/audit" className="text-sm text-brand-link hover:underline">
          ← Back to audit
        </Link>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold text-ink-1">{report.name}</h1>
        <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${STATUS_STYLES[report.status] ?? "bg-inset text-ink-2"}`}>
          {report.status}
        </span>
        {report.paidAt && (
          <span className="shrink-0 rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-800">
            PAID {new Date(report.paidAt).toLocaleDateString("en-CA")}
            {report.paidByName ? ` · ${report.paidByName}` : ""}
          </span>
        )}
      </div>

      <section className="grid grid-cols-1 gap-4 rounded-xl bg-card p-4 text-sm shadow-sm sm:grid-cols-2 lg:grid-cols-4">
        <div>
          <p className="text-xs uppercase text-ink-3">Owner</p>
          <p className="text-ink-1">{report.owner.displayName}</p>
          <p className="text-ink-3">{report.owner.email}</p>
        </div>
        <div>
          <p className="text-xs uppercase text-ink-3">Submitted</p>
          <p className="text-ink-1">{fmtDateTime(report.submittedAt)}</p>
        </div>
        <div>
          <p className="text-xs uppercase text-ink-3">Decided</p>
          <p className="text-ink-1">{fmtDateTime(report.decidedAt)}</p>
        </div>
        <div>
          <p className="text-xs uppercase text-ink-3">Sage exported</p>
          <p className="text-ink-1">{fmtDateTime(report.sageExportedAt)}</p>
        </div>
        <div>
          <p className="text-xs uppercase text-ink-3">Total (CAD)</p>
          <p className="text-ink-1" style={{ fontVariantNumeric: "tabular-nums" }}>
            {formatMoney(report.totalCad, "CAD")}
          </p>
        </div>
        {report.approverComment && (
          <div className="sm:col-span-2 lg:col-span-4">
            <p className="text-xs uppercase text-ink-3">Approver comment</p>
            <p className="text-ink-1">{report.approverComment}</p>
          </div>
        )}
      </section>

      <section>
        <h2 className="mb-2 text-lg font-semibold text-ink-1">Receipts ({report.receipts.length})</h2>
        {report.receipts.length === 0 ? (
          <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">No receipts on this report.</p>
        ) : (
          <div className="space-y-4">
            {report.receipts.map((r) => {
              const isPdf = r.imageUrl.toLowerCase().endsWith(".pdf") || r.scanStatus === "FAILED";
              // Plan 16 Task 2 fix round (Minor 2): detect by extension (r.isTxt), same signal
              // the other two .txt-rendering surfaces use - not by "did the read succeed"
              // (r.bodyText != null), which previously fell back to a broken <img> (there's no
              // image file for a .txt receipt) instead of the "(receipt text unavailable)"
              // message on a missing/unreadable file.
              const isTxt = r.isTxt;
              return (
                <div key={r.id} className="grid grid-cols-1 gap-4 rounded-xl bg-card p-4 shadow-sm lg:grid-cols-[minmax(0,220px)_1fr]">
                  <div>
                    {isTxt ? (
                      <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded border border-line bg-inset p-2 text-xs text-ink-1">
                        {r.bodyText ?? "(receipt text unavailable)"}
                      </pre>
                    ) : (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={r.imageUrl} alt="Receipt" className="max-h-64 w-full rounded object-contain" />
                    )}
                  </div>
                  <div className="text-sm">
                    <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                      <span className="font-medium text-ink-1">{r.merchantNormalized ?? r.merchant ?? "Unknown merchant"}</span>
                      <span className="text-ink-1" style={{ fontVariantNumeric: "tabular-nums" }}>
                        {rowTotal(r)}
                      </span>
                    </div>
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-ink-2 sm:grid-cols-3">
                      <div>
                        <dt className="text-xs text-ink-3">Purchase date</dt>
                        <dd>{r.purchaseDate ? new Date(r.purchaseDate).toLocaleDateString("en-CA") : "—"}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-ink-3">Jurisdiction</dt>
                        <dd>{r.jurisdiction ?? "—"}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-ink-3">Category</dt>
                        <dd>{r.categoryName ?? "—"}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-ink-3">Currency</dt>
                        <dd>{r.currency ?? "—"}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-ink-3">FX rate</dt>
                        <dd>
                          {r.fxRate ?? "—"}
                          {r.fxManual ? " (manual)" : ""}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-xs text-ink-3">Scan status</dt>
                        <dd>{r.scanStatus}</dd>
                      </div>
                      <div className="col-span-2 sm:col-span-3">
                        <dt className="text-xs text-ink-3">Reason</dt>
                        <dd>{r.reason ?? "—"}</dd>
                      </div>
                      {r.scanError && (
                        <div className="col-span-2 sm:col-span-3">
                          <dt className="text-xs text-ink-3">Scan error</dt>
                          <dd className="text-status-danger">{r.scanError}</dd>
                        </div>
                      )}
                    </dl>
                    {r.taxes.length > 0 && (
                      <table className="mt-3 w-full text-left text-xs">
                        <thead>
                          <tr className="text-ink-3">
                            <th className="pb-1 pr-3">Tax</th>
                            <th className="pb-1 pr-3">Amount</th>
                            <th className="pb-1 pr-3">CAD</th>
                            <th className="pb-1 pr-3">Rate</th>
                            <th className="pb-1">Reclaimable</th>
                          </tr>
                        </thead>
                        <tbody>
                          {r.taxes.map((t) => (
                            <tr key={t.id} className="border-t border-line">
                              <td className="py-1 pr-3">
                                {t.type}
                                {t.inferred && (
                                  <span className="ml-1 rounded-full bg-inset px-2 py-0.5 text-[10px] font-medium text-ink-2">
                                    Estimated
                                  </span>
                                )}
                              </td>
                              <td className="py-1 pr-3" style={{ fontVariantNumeric: "tabular-nums" }}>
                                {t.amount}
                              </td>
                              <td className="py-1 pr-3" style={{ fontVariantNumeric: "tabular-nums" }}>
                                {t.homeAmount ?? "—"}
                              </td>
                              <td className="py-1 pr-3">{t.rate ?? "—"}</td>
                              <td className="py-1">{t.reclaimable ? "Yes" : "No"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                    {isPdf && (
                      <a href={r.imageUrl} target="_blank" rel="noreferrer" className="mt-2 inline-block text-xs text-brand-link hover:underline">
                        Open file
                      </a>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section>
        <h2 className="mb-2 text-lg font-semibold text-ink-1">Audit log</h2>
        {report.auditLog.length === 0 ? (
          <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">No audit log entries.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl bg-card shadow-sm">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-line text-left text-ink-3">
                  <th className="p-3">When</th>
                  <th className="p-3">Action</th>
                  <th className="p-3">By</th>
                  <th className="p-3">Detail</th>
                </tr>
              </thead>
              <tbody>
                {report.auditLog.map((l, i) => (
                  <tr key={i} className="border-b border-line align-top">
                    <td className="p-3 whitespace-nowrap">{fmtDateTime(l.createdAt)}</td>
                    <td className="p-3">{l.action}</td>
                    <td className="p-3">{l.actorName ?? "—"}</td>
                    <td className="p-3 font-mono text-xs text-ink-3">
                      {l.detail ? JSON.stringify(l.detail) : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
