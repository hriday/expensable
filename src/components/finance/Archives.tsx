"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type BundleStatus = "PENDING" | "BUILDING" | "READY" | "FAILED";

type Bundle = {
  id: string;
  year: number;
  version: number;
  status: BundleStatus;
  sizeBytes: number | null;
  manifestSha256: string | null;
  createdAt: string;
  completedAt: string | null;
  requestedByName: string;
};

const POLL_MS = 4000;

function currentYear(): number {
  return new Date().getUTCFullYear();
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(1)} ${units[i]}`;
}

function statusLabel(status: BundleStatus): string {
  switch (status) {
    case "PENDING":
      return "Queued";
    case "BUILDING":
      return "Building…";
    case "READY":
      return "Ready";
    case "FAILED":
      return "Failed";
  }
}

function statusClass(status: BundleStatus): string {
  switch (status) {
    case "READY":
      return "text-green-700 dark:text-green-400";
    case "FAILED":
      return "text-red-700 dark:text-red-400";
    default:
      return "text-ink-3";
  }
}

export function Archives() {
  const [bundles, setBundles] = useState<Bundle[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [genYear, setGenYear] = useState(currentYear());
  const [generating, setGenerating] = useState(false);
  // Seq-guard against out-of-order responses (same pattern as FinanceDashboard/ItcReport).
  const seqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const res = await fetch("/api/finance/archives");
      const json = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (!res.ok || json === null) {
        setError(json?.error ?? "Failed to load archive bundles");
        return;
      }
      setError(null);
      setBundles(json.bundles);
    } catch {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setError("Failed to load archive bundles — check your connection");
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Poll only while some bundle is still BUILDING — a finished/empty list has nothing left
  // to watch, so don't keep a timer running forever.
  const hasBuilding = bundles.some((b) => b.status === "BUILDING" || b.status === "PENDING");
  useEffect(() => {
    if (!hasBuilding) return;
    const interval = setInterval(() => {
      refresh();
    }, POLL_MS);
    return () => clearInterval(interval);
  }, [hasBuilding, refresh]);

  async function handleGenerate() {
    setGenerating(true);
    setError(null);
    try {
      const res = await fetch("/api/finance/archives", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ year: genYear }),
      });
      const json = await res.json().catch(() => null);
      if (!mountedRef.current) return;
      if (!res.ok || json === null) {
        setError(json?.error ?? "Could not start archive build");
        return;
      }
      await refresh();
    } catch {
      if (!mountedRef.current) return;
      setError("Could not start archive build — check your connection");
    } finally {
      if (mountedRef.current) setGenerating(false);
    }
  }

  const yearOptions = Array.from({ length: 8 }, (_, i) => currentYear() - i);

  return (
    <div>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <label className="flex items-center gap-2 text-sm">
          <span className="text-ink-3">Year</span>
          <select
            value={genYear}
            onChange={(e) => setGenYear(Number(e.target.value))}
            className="rounded border border-line bg-card p-2 text-sm text-ink-1"
          >
            {yearOptions.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          disabled={generating}
          onClick={handleGenerate}
          className="rounded bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
        >
          Generate archive
        </button>
      </div>

      <p className="mb-4 text-sm text-ink-3">
        Bundles are point-in-time snapshots: a report marked paid after a bundle was
        generated stays unpaid in that bundle forever. Generate a new version to
        capture later payment activity before handing a year to auditors.
      </p>

      {error && <p className="mb-4 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      {!loading && bundles.length === 0 ? (
        <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">
          No archive bundles yet — generate one for a calendar year above.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-xl bg-card shadow-sm">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b border-line text-left text-ink-3">
                <th className="p-3">Year</th>
                <th className="p-3">Version</th>
                <th className="p-3">Status</th>
                <th className="p-3">Requested by</th>
                <th className="p-3">Requested</th>
                <th className="p-3 text-right">Size</th>
                <th className="p-3">Manifest SHA-256</th>
                <th className="p-3"></th>
              </tr>
            </thead>
            <tbody>
              {bundles.map((b) => (
                <tr key={b.id} className="border-b border-line">
                  <td className="p-3">{b.year}</td>
                  <td className="p-3">v{b.version}</td>
                  <td className={`p-3 font-medium ${statusClass(b.status)}`}>{statusLabel(b.status)}</td>
                  <td className="p-3">{b.requestedByName}</td>
                  <td className="p-3">{b.createdAt.slice(0, 10)}</td>
                  <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                    {formatBytes(b.sizeBytes)}
                  </td>
                  <td className="p-3 font-mono text-xs text-ink-3">
                    {b.manifestSha256 ? `${b.manifestSha256.slice(0, 12)}…` : ""}
                  </td>
                  <td className="p-3 text-right">
                    {b.status === "READY" && (
                      <a
                        href={`/api/finance/archives/${b.id}/download`}
                        className="text-brand-link hover:underline"
                      >
                        Download
                      </a>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {loading && <p className="mt-2 text-xs text-ink-3">Loading…</p>}
    </div>
  );
}
