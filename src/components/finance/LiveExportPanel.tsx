"use client";

// Generalized live-connector panel (Task 8 of the Xero live connector): the /finance/export
// panel shown instead of the Download button whenever the active export target is a "live"
// target (quickbooks-online, xero-online). Originally QuickBooksPanel.tsx (Task 10 of the
// QuickBooks live connector) — renamed and given a `provider` prop so the SAME component
// serves both targets rather than duplicating this file. Every provider-specific detail
// (endpoint URLs, display labels, the payee-mode noun) arrives as a plain prop from
// ExportView.tsx, which picks the right set by the active target id; nothing here is hardcoded
// to one provider.
//
// Connection state (connected/orgLabel) and the saved live config's payeeMode arrive as PROPS
// from the server (quickbooksPanelProps / xeroPanelProps in
// src/lib/export/settings-card-props.ts) — this component stays db-free and only ever talks to
// the app's own API routes via fetch, same as every other finance client component (see
// ExportView.tsx's handleExport for the same fetch pattern: same-origin, no extra CSRF header
// needed — assertSameOrigin checks the browser-set Origin/Referer header, not anything this
// component has to add).
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { formatMoney } from "@/lib/format";
import type { ReportRow } from "./ExportView";
import type { PostResult } from "@/lib/integrations/live-adapter";

export type LiveProvider = "quickbooks" | "xero" | "sage" | "netsuite";

export type LiveExportPanelProps = {
  provider: LiveProvider;
  // Display name used in buttons/errors — "QuickBooks" | "Xero".
  providerLabel: string;
  // Full app name used only in the "Not connected to ..." line — "QuickBooks Online" | "Xero"
  // (preserves the QuickBooks panel's original exact wording).
  appLabel: string;
  // What this provider calls the entity a report bills against — "vendor" | "contact".
  payeeNoun: string;
  // What gets posted — "Bill" | "Invoice" — used in "View {recordLabel}".
  recordLabel: string;
  connectHref: string;
  // "redirect" (OAuth: connectHref is a GET link) or "credentials" (Sage: render an inline form
  // that POSTs companyId/userId/userPassword to connectHref). Defaults to "redirect".
  connectMode?: "redirect" | "credentials";
  postUrl: string;
  voidUrl: string;
  disconnectUrl: string;
  connected: boolean;
  // Pre-formatted connection identifier, e.g. "realm abc123" or "org Acme Inc" — null when
  // there's nothing to show (never connected, or connected with no identifying label yet).
  orgLabel: string | null;
  // The saved live config's payeeMode ("single" | "per-employee" | undefined) — QboLiveConfig
  // and XeroLiveConfig share this exact field, so ExportView passes it through directly.
  payeeMode: string | undefined;
  lists: { exportable: ReportRow[]; exported: ReportRow[] };
  loading: boolean;
  // Re-fetches the exportable/exported lists (owned by ExportView) — called after a post or
  // void so a report moves between the two lists without a full page reload.
  onRefresh: () => Promise<void>;
};

function toggleId(set: Set<string>, id: string): Set<string> {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

function payeeModeSummary(payeeMode: string | undefined, noun: string): string {
  if (payeeMode === "single") return `one shared ${noun}`;
  if (payeeMode === "per-employee") return "per-employee";
  return "not configured";
}

export function LiveExportPanel({
  providerLabel,
  appLabel,
  payeeNoun,
  recordLabel,
  connectHref,
  connectMode = "redirect",
  postUrl,
  voidUrl,
  disconnectUrl,
  connected,
  orgLabel,
  payeeMode,
  lists,
  loading,
  onRefresh,
}: LiveExportPanelProps) {
  const router = useRouter();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [posting, setPosting] = useState(false);
  // Keyed by reportId so a retry or a later post of the same report simply replaces its row —
  // persists across a refresh (which may move the report from exportable to exported) so the
  // ✓/✗ + link/error stays visible until explicitly dismissed or voided.
  const [results, setResults] = useState<Map<string, PostResult>>(new Map());
  const [voiding, setVoiding] = useState<Set<string>>(new Set());
  const [disconnecting, setDisconnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function reportName(id: string): string {
    return lists.exportable.find((r) => r.id === id)?.name ?? lists.exported.find((r) => r.id === id)?.name ?? id;
  }

  function dismissResult(id: string) {
    setResults((prev) => {
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
  }

  async function postReports(ids: string[]) {
    if (ids.length === 0) return;
    setPosting(true);
    setError(null);
    try {
      const res = await fetch(postUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reportIds: ids }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? `${providerLabel} post failed`);
        return;
      }
      setResults((prev) => {
        const next = new Map(prev);
        for (const r of data.results as PostResult[]) next.set(r.reportId, r);
        return next;
      });
      setSelected((prev) => {
        const next = new Set(prev);
        for (const id of ids) next.delete(id);
        return next;
      });
      await onRefresh();
    } catch {
      setError(`${providerLabel} post failed — check your connection`);
    } finally {
      setPosting(false);
    }
  }

  async function voidReport(reportId: string) {
    setVoiding((s) => new Set(s).add(reportId));
    setError(null);
    try {
      const res = await fetch(voidUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reportId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? `${providerLabel} void failed`);
        return;
      }
      dismissResult(reportId);
      await onRefresh();
    } catch {
      setError(`${providerLabel} void failed — check your connection`);
    } finally {
      setVoiding((s) => {
        const next = new Set(s);
        next.delete(reportId);
        return next;
      });
    }
  }

  async function disconnect() {
    setDisconnecting(true);
    setError(null);
    try {
      const res = await fetch(disconnectUrl, { method: "POST" });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "Disconnect failed");
        return;
      }
      // No GET status endpoint exists for the connection — re-render the server component
      // tree so a fresh quickbooksPanelProps()/xeroPanelProps() read replaces
      // connected/orgLabel/payeeMode.
      router.refresh();
    } catch {
      setError("Disconnect failed — check your connection");
    } finally {
      setDisconnecting(false);
    }
  }

  return (
    <div>
      {error && (
        <p className="mb-4 whitespace-pre-wrap rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>
      )}

      {/* Connection banner */}
      <div className="mb-6 flex items-center justify-between rounded-xl bg-card p-4 shadow-sm">
        <div>
          {connected ? (
            <p className="text-sm text-ink-1">
              <span className="mr-2 inline-block rounded-full bg-status-success/10 px-2 py-0.5 text-xs font-medium text-status-success">
                Connected
              </span>
              {orgLabel}
            </p>
          ) : (
            <p className="text-sm text-ink-2">Not connected to {appLabel}.</p>
          )}
          <p className="mt-1 text-xs text-ink-3">
            {payeeNoun.charAt(0).toUpperCase() + payeeNoun.slice(1)} mode: {payeeModeSummary(payeeMode, payeeNoun)}
            {" · "}
            <Link href="/finance/rules" className="text-brand-link hover:underline">
              Edit {providerLabel} settings
            </Link>
          </p>
        </div>
        {connected ? (
          <button
            type="button"
            onClick={disconnect}
            disabled={disconnecting}
            className="rounded border border-line bg-card px-3 py-1.5 text-sm font-medium text-ink-2 shadow-sm hover:bg-inset disabled:opacity-50"
          >
            {disconnecting ? "Disconnecting…" : "Disconnect"}
          </button>
        ) : connectMode === "credentials" ? (
          <SageConnectForm
            connectHref={connectHref}
            providerLabel={providerLabel}
            onConnected={() => router.refresh()}
          />
        ) : (
          <a
            href={connectHref}
            className="rounded bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground hover:opacity-90"
          >
            Connect {providerLabel}
          </a>
        )}
      </div>

      {/* Post results (persists across refresh — a successful post moves its report out of
          "Exportable" below, so this is the only place its ✓/link keeps showing). */}
      {results.size > 0 && (
        <div className="mb-6 rounded-xl bg-card p-4 shadow-sm">
          <h3 className="mb-2 text-sm font-semibold text-ink-1">Post results</h3>
          <ul className="flex flex-col gap-2">
            {[...results.values()].map((r) => (
              <li key={r.reportId} className="flex items-center justify-between gap-3 text-sm">
                <span className="flex min-w-0 items-center gap-2">
                  {r.ok ? (
                    <span className="text-status-success">✓</span>
                  ) : (
                    <span className="text-red-700">✗</span>
                  )}
                  <span className="truncate">{reportName(r.reportId)}</span>
                  {r.ok && r.externalUrl && (
                    <a
                      href={r.externalUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="text-brand-link hover:underline"
                    >
                      View {recordLabel}
                    </a>
                  )}
                  {!r.ok && r.error && <span className="truncate text-ink-3">{r.error}</span>}
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  {!r.ok && (
                    <button
                      type="button"
                      onClick={() => postReports([r.reportId])}
                      disabled={posting}
                      className="rounded border border-line px-2 py-1 text-xs text-ink-2 hover:bg-inset disabled:opacity-50"
                    >
                      Retry
                    </button>
                  )}
                  <button
                    type="button"
                    aria-label="Dismiss"
                    onClick={() => dismissResult(r.reportId)}
                    className="rounded border border-line px-2 py-1 text-xs text-ink-3 hover:bg-inset"
                  >
                    ✕
                  </button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Exportable reports — "Post to {providerLabel}" replaces the file-target Download button. */}
      <section className="mb-8">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-lg font-medium">Exportable reports</h2>
          <button
            type="button"
            disabled={!connected || posting || selected.size === 0}
            onClick={() => postReports([...selected])}
            className="rounded bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
          >
            {posting ? "Posting…" : `Post to ${providerLabel}`}
          </button>
        </div>
        {!connected && (
          <p className="mb-2 text-xs text-amber-700">Connect {providerLabel} above before posting.</p>
        )}
        {!loading && lists.exportable.length === 0 ? (
          <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">
            No approved reports awaiting export.
          </p>
        ) : (
          <div className="overflow-x-auto rounded-xl bg-card shadow-sm">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-line text-left text-ink-3">
                  <th className="p-3"></th>
                  <th className="p-3">Report</th>
                  <th className="p-3">Owner</th>
                  <th className="p-3 text-right">Total</th>
                  <th className="p-3 text-right">Receipts</th>
                </tr>
              </thead>
              <tbody>
                {lists.exportable.map((r) => (
                  <tr key={r.id} className="border-b border-line">
                    <td className="p-3">
                      <input
                        type="checkbox"
                        checked={selected.has(r.id)}
                        onChange={() => setSelected((s) => toggleId(s, r.id))}
                      />
                    </td>
                    <td className="p-3">
                      <Link href={`/reports/${r.id}`} className="text-brand-link hover:underline">
                        {r.name}
                      </Link>
                    </td>
                    <td className="p-3">{r.owner}</td>
                    <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                      {formatMoney(r.total, "CAD")}
                    </td>
                    <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                      {r.receiptCount}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Already exported — a "Void" button per row replaces the Re-download button. */}
      <section>
        <h2 className="mb-2 text-lg font-medium">Already exported</h2>
        {!loading && lists.exported.length === 0 ? (
          <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">No reports exported yet.</p>
        ) : (
          <div className="overflow-x-auto rounded-xl bg-card shadow-sm">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-line text-left text-ink-3">
                  <th className="p-3">Report</th>
                  <th className="p-3">Owner</th>
                  <th className="p-3 text-right">Total</th>
                  <th className="p-3"></th>
                </tr>
              </thead>
              <tbody>
                {lists.exported.map((r) => (
                  <tr key={r.id} className="border-b border-line">
                    <td className="p-3">
                      <Link href={`/reports/${r.id}`} className="text-brand-link hover:underline">
                        {r.name}
                      </Link>
                    </td>
                    <td className="p-3">{r.owner}</td>
                    <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                      {formatMoney(r.total, "CAD")}
                    </td>
                    <td className="p-3 text-right">
                      <button
                        type="button"
                        disabled={voiding.has(r.id)}
                        onClick={() => voidReport(r.id)}
                        className="rounded border border-line px-2 py-1 text-xs text-red-700 hover:bg-red-50 disabled:opacity-50"
                      >
                        {voiding.has(r.id) ? "Voiding…" : "Void"}
                      </button>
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

// Sage's credential-connect form (Task 8): unlike QuickBooks/Xero (OAuth redirect — a plain
// <a href={connectHref}>), Sage Intacct has no OAuth flow — the company is bound by POSTing its
// company id + a dedicated web-services user's id/password to connectHref (see
// validateAndSaveSageConnection in sage/connect.ts, which mints a throwaway session to validate
// the credentials before storing them encrypted). The password lives ONLY in this component's
// local state — cleared immediately on a successful connect, never sent anywhere but this one
// fetch, never logged, never lifted into any parent/global state.
function SageConnectForm({
  connectHref,
  providerLabel,
  onConnected,
}: {
  connectHref: string;
  providerLabel: string;
  onConnected: () => void;
}) {
  const [companyId, setCompanyId] = useState("");
  const [userId, setUserId] = useState("");
  const [userPassword, setUserPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch(connectHref, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ companyId, userId, userPassword }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setErr(data?.error ?? `Could not connect to ${providerLabel}`);
        return;
      }
      setUserPassword("");
      onConnected();
    } catch {
      setErr(`Could not connect to ${providerLabel} — check your connection`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2">
      {err && <p className="text-xs text-red-700">{err}</p>}
      <input
        value={companyId}
        onChange={(e) => setCompanyId(e.target.value)}
        placeholder="Company ID"
        required
        className="rounded border border-line px-2 py-1 text-sm"
      />
      <input
        value={userId}
        onChange={(e) => setUserId(e.target.value)}
        placeholder="Web-services user ID"
        required
        className="rounded border border-line px-2 py-1 text-sm"
      />
      <input
        value={userPassword}
        onChange={(e) => setUserPassword(e.target.value)}
        type="password"
        placeholder="Password"
        required
        className="rounded border border-line px-2 py-1 text-sm"
      />
      <button
        type="submit"
        disabled={busy}
        className="rounded bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
      >
        {busy ? "Connecting…" : `Connect ${providerLabel}`}
      </button>
    </form>
  );
}
