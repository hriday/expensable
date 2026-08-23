"use client";

import Link from "next/link";
import { Fragment, useCallback, useEffect, useRef, useState } from "react";

// Matches GET /api/finance/banking's masked row shape exactly (H3): no full account numbers.
type SummaryRow = {
  userId: string;
  displayName: string;
  email: string;
  confirmedAt: string | null;
  hasImage: boolean;
  accountLast3: string | null;
};

// Matches GET /api/finance/banking/[userId]'s full row shape (audited on the server).
type RevealedRow = {
  userId: string;
  displayName: string;
  email: string;
  confirmedAt: string | null;
  hasImage: boolean;
  transitNumber: string | null;
  institutionNumber: string | null;
  accountNumber: string | null;
};

export function FinanceBanking() {
  const [rows, setRows] = useState<SummaryRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Record<string, RevealedRow>>({});
  const [revealing, setRevealing] = useState<string | null>(null);
  const [revealError, setRevealError] = useState<Record<string, string>>({});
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
      const res = await fetch("/api/finance/banking");
      const json = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok || json === null) {
        setError(json?.error ?? "Failed to load banking info");
        return;
      }
      setError(null);
      setRows(json.rows);
    } catch {
      if (!mountedRef.current) return;
      setError("Failed to load banking info — check your connection");
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Each reveal hits the per-user endpoint, which writes a banking.view audit row. Full numbers
  // are only ever fetched on demand, never bulk-loaded with the list.
  const reveal = useCallback(async (userId: string) => {
    setRevealing(userId);
    setRevealError((prev) => {
      const next = { ...prev };
      delete next[userId];
      return next;
    });
    try {
      const res = await fetch(`/api/finance/banking/${userId}`);
      const json = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok || json === null) {
        setRevealError((prev) => ({ ...prev, [userId]: json?.error ?? "Failed to reveal" }));
        return;
      }
      setRevealed((prev) => ({ ...prev, [userId]: json.row }));
    } catch {
      if (!mountedRef.current) return;
      setRevealError((prev) => ({ ...prev, [userId]: "Failed to reveal — check your connection" }));
    } finally {
      if (mountedRef.current) setRevealing(null);
    }
  }, []);

  return (
    <div>
      {error && <p className="mb-4 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      {!loading && rows.length === 0 ? (
        <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">
          No one has submitted direct deposit banking info yet.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-xl bg-card shadow-sm">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b border-line text-left text-ink-3">
                <th className="p-3">Name</th>
                <th className="p-3">Email</th>
                <th className="p-3">Confirmed</th>
                <th className="p-3">Account</th>
                <th className="p-3">Cheque image</th>
                <th className="p-3"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const full = revealed[r.userId];
                const isOpen = expanded === r.userId;
                return (
                  <Fragment key={r.userId}>
                    <tr className="border-b border-line">
                      <td className="p-3">
                        <Link href={`/finance/people/${r.userId}`} className="text-brand-link hover:underline">
                          {r.displayName}
                        </Link>
                      </td>
                      <td className="p-3">{r.email}</td>
                      <td className="p-3">
                        {r.confirmedAt ? new Date(r.confirmedAt).toLocaleDateString() : "Not confirmed"}
                      </td>
                      <td className="p-3" style={{ fontVariantNumeric: "tabular-nums" }}>
                        {r.accountLast3 ? `•••${r.accountLast3}` : "—"}
                      </td>
                      <td className="p-3">{r.hasImage ? "Yes" : "No"}</td>
                      <td className="p-3 text-right">
                        <button
                          type="button"
                          onClick={() => setExpanded(isOpen ? null : r.userId)}
                          className="text-brand-link hover:underline"
                        >
                          {isOpen ? "Hide" : "View"}
                        </button>
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="border-b border-line bg-inset">
                        <td colSpan={6} className="p-4">
                          {!full ? (
                            <div className="flex flex-col items-start gap-2">
                              <p className="text-sm text-ink-3">
                                Full banking numbers are hidden. Revealing them is recorded in the audit log.
                              </p>
                              {revealError[r.userId] && (
                                <p className="text-sm text-red-700">{revealError[r.userId]}</p>
                              )}
                              <button
                                type="button"
                                onClick={() => reveal(r.userId)}
                                disabled={revealing === r.userId}
                                className="rounded border border-line px-3 py-1 text-sm text-brand-link hover:underline disabled:opacity-50"
                              >
                                {revealing === r.userId ? "Revealing…" : "Reveal numbers"}
                              </button>
                            </div>
                          ) : (
                            <div className="flex flex-wrap items-start gap-6">
                              <dl className="space-y-1 text-sm">
                                <div className="flex gap-2">
                                  <dt className="text-ink-3">Transit</dt>
                                  <dd className="font-medium" style={{ fontVariantNumeric: "tabular-nums" }}>
                                    {full.transitNumber ?? "—"}
                                  </dd>
                                </div>
                                <div className="flex gap-2">
                                  <dt className="text-ink-3">Institution</dt>
                                  <dd className="font-medium" style={{ fontVariantNumeric: "tabular-nums" }}>
                                    {full.institutionNumber ?? "—"}
                                  </dd>
                                </div>
                                <div className="flex gap-2">
                                  <dt className="text-ink-3">Account</dt>
                                  <dd className="font-medium" style={{ fontVariantNumeric: "tabular-nums" }}>
                                    {full.accountNumber ?? "—"}
                                  </dd>
                                </div>
                              </dl>
                              {r.hasImage && (
                                // eslint-disable-next-line @next/next/no-img-element
                                <img
                                  src={`/api/profile/banking/image?userId=${r.userId}`}
                                  alt="Void cheque"
                                  className="max-h-64 rounded border border-line"
                                />
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
