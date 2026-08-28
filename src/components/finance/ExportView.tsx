"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatMoney } from "@/lib/format";
import { EXPORT_TARGET_IDS, type ExportTargetId } from "@/lib/export/targets";
import { LiveExportPanel } from "./LiveExportPanel";
// Type-only — settings-card-props.ts imports connection-store/db at runtime, but a `import
// type` is fully erased at build time (same precedent as ExportSettingsCard.tsx importing
// ExportSettingsCardProps from the same module), so this stays db-free in the client bundle.
import type {
  QuickBooksPanelProps as QboServerProps,
  XeroPanelProps as XeroServerProps,
  SagePanelProps as SageServerProps,
  NetSuitePanelProps as NetSuiteServerProps,
} from "@/lib/export/settings-card-props";

// Spec E Task 9: generalized from SageExport.tsx (Sage-only) into a target-agnostic view.
// EXPORT_TARGET_IDS/ExportTargetId are imported from "@/lib/export/targets" (not
// "@/lib/settings") deliberately — settings.ts pulls in @prisma/client + "@/lib/db" and is
// not safe to import from a "use client" module; targets.ts is the db-free source of these
// three (see its own header comment).
const TARGET_LABELS: Record<ExportTargetId, string> = {
  "sage-intacct": "Sage Intacct",
  quickbooks: "QuickBooks",
  xero: "Xero",
  netsuite: "NetSuite",
  "custom-csv": "Custom CSV",
  // Live target — Download is disabled server-side (accounting-export route returns 400) for
  // this id today; a later task adds the "Post to QuickBooks" flow this label belongs to.
  "quickbooks-online": "QuickBooks Online (live sync)",
  "xero-online": "Xero (live sync)",
  "sage-intacct-live": "Sage Intacct (live sync)",
  "netsuite-online": "NetSuite (live sync)",
};

// Matches GET /api/finance/accounting-export's per-report shape exactly (owner is a
// flattened displayName string, not {displayName} — read from the route, not assumed).
// Exported so LiveExportPanel.tsx (Task 10, generalized in Task 8 of the Xero live connector)
// can share this shape without redefining it.
export type ReportRow = {
  id: string;
  name: string;
  owner: string;
  total: number;
  receiptCount: number;
  decidedAt: string | null;
  paidAt: string | null;
  paidByName: string | null;
  // Plan 18 Task 2: distinct Sage LOCATION_ID codes across this report's receipts, sorted.
  // More than one means the report needs its receipts reassigned to a single entity before
  // exporting cleanly — see EntityChip below.
  entityCodes: string[];
};

// Plan 18 Task 2: a single chip when the report's receipts all share one entity; a visually
// distinct "mixed" (amber-family, same precedent as ApprovalCard's escalation badge) chip
// listing every code when they don't — so finance sees at a glance which reports need a
// receipt moved (via the report page's per-receipt entity control) before exporting.
function EntityChip({ codes }: { codes: string[] }) {
  if (codes.length === 0) return null;
  const mixed = codes.length > 1;
  return (
    <span
      className={
        mixed
          ? "inline-block rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-900/30 dark:text-amber-300"
          : "inline-block rounded-full bg-inset px-2 py-0.5 text-xs font-medium text-ink-2"
      }
      title={mixed ? "Receipts on multiple entities — reassign before exporting" : undefined}
    >
      {codes.join(" ")}
    </span>
  );
}

type Lists = { exportable: ReportRow[]; exported: ReportRow[] };

const EMPTY: Lists = { exportable: [], exported: [] };

function toggleId(set: Set<string>, id: string): Set<string> {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

// Pulls the filename out of a Content-Disposition: attachment; filename="..." header — the
// dispatch route (Task 8) always sets one per-target (sage-export-*.csv, quickbooks-*.csv,
// etc.), so honoring it keeps the downloaded file named correctly without this component
// having to know each adapter's naming scheme. Falls back to a generic target-tagged name
// if the header is missing or unparseable.
function filenameFromContentDisposition(header: string | null, targetId: ExportTargetId): string {
  if (header) {
    const match = /filename="?([^";]+)"?/.exec(header);
    if (match?.[1]) return match[1];
  }
  return `${targetId}-export-${new Date().toISOString().slice(0, 10)}.csv`;
}

export function ExportView({
  initialTarget,
  qbo,
  xero,
  sagePanel,
  netsuitePanel,
}: {
  initialTarget: ExportTargetId;
  qbo: QboServerProps;
  xero: XeroServerProps;
  sagePanel: SageServerProps;
  netsuitePanel: NetSuiteServerProps;
}) {
  const [lists, setLists] = useState<Lists>(EMPTY);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedExportable, setSelectedExportable] = useState<Set<string>>(new Set());
  const [selectedExported, setSelectedExported] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [paidInFlight, setPaidInFlight] = useState<Set<string>>(new Set());
  const [target, setTarget] = useState<ExportTargetId>(initialTarget);
  const [targetSaving, setTargetSaving] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/finance/accounting-export");
      const json = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok || json === null) {
        setError(json?.error ?? "Failed to load export lists");
        return;
      }
      setLists(json);
    } catch {
      if (!mountedRef.current) return;
      setError("Failed to load export lists — check your connection");
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Target selector: POSTs the new value to the dedicated FINANCE-permitted endpoint and
  // only commits the UI state on success — reverts (and surfaces the server's error
  // verbatim) on failure so the dropdown never silently drifts from what's actually stored.
  async function handleTargetChange(next: ExportTargetId) {
    const previous = target;
    setTarget(next);
    setTargetSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/finance/export-target", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target: next }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || json === null) {
        setError(json?.error ?? "Failed to update the active export target");
        setTarget(previous);
      }
    } catch {
      setError("Failed to update the active export target — check your connection");
      setTarget(previous);
    } finally {
      setTargetSaving(false);
    }
  }

  // POST-download flow: fetch -> !ok parses the JSON error and surfaces it verbatim (Global
  // Constraints: esp. the missing-glCode/tax-detail offender list must not be reworded); ok
  // streams the file as a blob -> object URL -> temporary <a download> click -> revoke. Then
  // refresh both lists so an export moves its reports from "exportable" to "already exported".
  async function handleExport(reportIds: string[], reexport: boolean) {
    if (reportIds.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      const url = reexport ? "/api/finance/accounting-export?reexport=1" : "/api/finance/accounting-export";
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reportIds }),
      });
      if (!res.ok) {
        const json = await res.json().catch(() => null);
        setError(json?.error ?? "Export failed");
        return;
      }
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = objectUrl;
      a.download = filenameFromContentDisposition(res.headers.get("Content-Disposition"), target);
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(objectUrl);
      setSelectedExportable(new Set());
      setSelectedExported(new Set());
      await refresh();
    } catch {
      setError("Export failed — check your connection");
    } finally {
      setBusy(false);
    }
  }

  // PATCHes /api/finance/reports/[id]/paid. Optimistically flips the row's paidAt before
  // the request resolves (mirrors the pattern in Report reason edits elsewhere: instant
  // feedback, revert on failure), disables the row's checkbox for the duration via
  // paidInFlight, and surfaces the server's error verbatim on failure instead of guessing.
  // On success it re-fetches both lists so paidByName reflects the actor the server
  // actually recorded (the PATCH response only returns paidAt).
  async function togglePaid(row: ReportRow) {
    const nextPaid = row.paidAt === null;
    const previous = row;
    setPaidInFlight((s) => new Set(s).add(row.id));
    setError(null);
    setLists((prev) => ({
      ...prev,
      exported: prev.exported.map((r) =>
        r.id === row.id ? { ...r, paidAt: nextPaid ? new Date().toISOString() : null, paidByName: null } : r
      ),
    }));
    try {
      const res = await fetch(`/api/finance/reports/${row.id}/paid`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ paid: nextPaid }),
      });
      const data = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok || data === null) {
        setError(data?.error ?? "could not update paid status");
        setLists((prev) => ({
          ...prev,
          exported: prev.exported.map((r) => (r.id === row.id ? previous : r)),
        }));
        return;
      }
      await refresh();
    } catch {
      if (!mountedRef.current) return;
      setError("could not update paid status — check your connection");
      setLists((prev) => ({
        ...prev,
        exported: prev.exported.map((r) => (r.id === row.id ? previous : r)),
      }));
    } finally {
      if (mountedRef.current) {
        setPaidInFlight((s) => {
          const next = new Set(s);
          next.delete(row.id);
          return next;
        });
      }
    }
  }

  function ReportsTable({
    rows,
    selected,
    onToggle,
    showPaid,
  }: {
    rows: ReportRow[];
    selected: Set<string>;
    onToggle: (id: string) => void;
    showPaid?: boolean;
  }) {
    return (
      <div className="overflow-x-auto rounded-xl bg-card shadow-sm">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr className="border-b border-line text-left text-ink-3">
              <th className="p-3"></th>
              <th className="p-3">Report</th>
              <th className="p-3">Entity</th>
              <th className="p-3">Owner</th>
              <th className="p-3 text-right">Total</th>
              <th className="p-3 text-right">Receipts</th>
              <th className="p-3">Decided</th>
              {showPaid && <th className="p-3">Paid</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-b border-line">
                <td className="p-3">
                  <input type="checkbox" checked={selected.has(r.id)} onChange={() => onToggle(r.id)} />
                </td>
                <td className="p-3">
                  {/* Plan 18 Task 2: links to the report page, where the per-receipt entity
                      control lives, so finance can fix a "mixed" report before exporting. */}
                  <Link href={`/reports/${r.id}`} className="text-brand-link hover:underline">
                    {r.name}
                  </Link>
                </td>
                <td className="p-3">
                  <EntityChip codes={r.entityCodes} />
                </td>
                <td className="p-3">{r.owner}</td>
                <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {formatMoney(r.total, "CAD")}
                </td>
                <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {r.receiptCount}
                </td>
                <td className="p-3">{r.decidedAt ? r.decidedAt.slice(0, 10) : ""}</td>
                {showPaid && (
                  <td className="p-3">
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={r.paidAt !== null}
                        disabled={paidInFlight.has(r.id)}
                        onChange={() => togglePaid(r)}
                      />
                      {r.paidAt !== null && (
                        <span className="text-ink-3">
                          {r.paidAt.slice(0, 10)}
                          {r.paidByName ? ` · ${r.paidByName}` : ""}
                        </span>
                      )}
                    </label>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }

  return (
    <div>
      {error && (
        <p className="mb-4 whitespace-pre-wrap rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>
      )}

      <div className="mb-6 flex items-center gap-3 rounded-xl bg-card p-4 shadow-sm">
        <label htmlFor="export-target" className="text-sm font-medium text-ink-2">
          Accounting target
        </label>
        <select
          id="export-target"
          value={target}
          disabled={targetSaving}
          onChange={(e) => handleTargetChange(e.target.value as ExportTargetId)}
          className="rounded border border-line bg-card px-2 py-1 text-sm disabled:opacity-50"
        >
          {EXPORT_TARGET_IDS.map((id) => (
            <option key={id} value={id}>
              {TARGET_LABELS[id]}
            </option>
          ))}
        </select>
        {targetSaving && <span className="text-xs text-ink-3">Saving…</span>}
      </div>

      {target === "quickbooks-online" || target === "xero-online" || target === "sage-intacct-live" || target === "netsuite-online" ? (
        // Live target: no downloadable file — LiveExportPanel owns its own connect/post/void
        // flow against the exportable/exported lists this component already fetches. Endpoints
        // and display labels are picked here by the active target so the same component serves
        // all three live providers (see LiveExportPanel.tsx's header comment).
        target === "quickbooks-online" ? (
          <LiveExportPanel
            provider="quickbooks"
            providerLabel="QuickBooks"
            appLabel="QuickBooks Online"
            payeeNoun="vendor"
            recordLabel="Bill"
            connectHref="/api/finance/integrations/quickbooks/connect"
            postUrl="/api/finance/integrations/quickbooks/post"
            voidUrl="/api/finance/integrations/quickbooks/void"
            disconnectUrl="/api/finance/integrations/quickbooks/disconnect"
            connected={qbo.connected}
            orgLabel={qbo.realmId ? `realm ${qbo.realmId}` : null}
            payeeMode={qbo.config.payeeMode}
            lists={lists}
            loading={loading}
            onRefresh={refresh}
          />
        ) : target === "xero-online" ? (
          <LiveExportPanel
            provider="xero"
            providerLabel="Xero"
            appLabel="Xero"
            payeeNoun="contact"
            recordLabel="Invoice"
            connectHref="/api/finance/integrations/xero/connect"
            postUrl="/api/finance/integrations/xero/post"
            voidUrl="/api/finance/integrations/xero/void"
            disconnectUrl="/api/finance/integrations/xero/disconnect"
            connected={xero.connected}
            orgLabel={xero.orgName ? `org ${xero.orgName}` : null}
            payeeMode={xero.config.payeeMode}
            lists={lists}
            loading={loading}
            onRefresh={refresh}
          />
        ) : target === "sage-intacct-live" ? (
          <LiveExportPanel
            provider="sage"
            connectMode="credentials"
            providerLabel="Sage Intacct"
            appLabel="Sage Intacct"
            payeeNoun="vendor"
            recordLabel="Bill"
            connectHref="/api/finance/integrations/sage/connect"
            postUrl="/api/finance/integrations/sage/post"
            voidUrl="/api/finance/integrations/sage/void"
            disconnectUrl="/api/finance/integrations/sage/disconnect"
            connected={sagePanel.connected}
            orgLabel={sagePanel.companyId ? `company ${sagePanel.companyId}` : null}
            payeeMode={sagePanel.config.payeeMode}
            lists={lists}
            loading={loading}
            onRefresh={refresh}
          />
        ) : (
          <LiveExportPanel
            provider="netsuite"
            providerLabel="NetSuite"
            appLabel="NetSuite"
            payeeNoun="vendor"
            recordLabel="Bill"
            connectHref="/api/finance/integrations/netsuite/connect"
            postUrl="/api/finance/integrations/netsuite/post"
            voidUrl="/api/finance/integrations/netsuite/void"
            disconnectUrl="/api/finance/integrations/netsuite/disconnect"
            connected={netsuitePanel.connected}
            orgLabel={netsuitePanel.orgLabel}
            payeeMode={netsuitePanel.config.payeeMode}
            lists={lists}
            loading={loading}
            onRefresh={refresh}
          />
        )
      ) : (
        <>
          <section className="mb-8">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-lg font-medium">Exportable reports</h2>
              <button
                type="button"
                disabled={busy || selectedExportable.size === 0}
                onClick={() => handleExport([...selectedExportable], false)}
                className="rounded bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
              >
                Download {TARGET_LABELS[target]} export
              </button>
            </div>
            {!loading && lists.exportable.length === 0 ? (
              <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">
                No approved reports awaiting export.
              </p>
            ) : (
              <ReportsTable
                rows={lists.exportable}
                selected={selectedExportable}
                onToggle={(id) => setSelectedExportable((s) => toggleId(s, id))}
              />
            )}
          </section>

          <section>
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-lg font-medium">Already exported</h2>
              <button
                type="button"
                disabled={busy || selectedExported.size === 0}
                onClick={() => handleExport([...selectedExported], true)}
                className="rounded bg-card px-3 py-1.5 text-sm font-medium text-ink-2 shadow-sm hover:bg-inset disabled:opacity-50"
              >
                Re-download
              </button>
            </div>
            {!loading && lists.exported.length === 0 ? (
              <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">No reports exported yet.</p>
            ) : (
              <ReportsTable
                rows={lists.exported}
                selected={selectedExported}
                onToggle={(id) => setSelectedExported((s) => toggleId(s, id))}
                showPaid
              />
            )}
          </section>
        </>
      )}
    </div>
  );
}
