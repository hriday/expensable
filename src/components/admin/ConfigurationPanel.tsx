"use client";

import { useRef, useState } from "react";

// Plan: OSS "Spec A" Task 9 — the UI for /api/admin/config (Task 8). Two independent pairs of
// actions: the full JSON bundle (entities/departments/categories/settings, for backup and
// re-provisioning a new instance) and the categories-only CSV (a chart-of-accounts a finance
// team can maintain in a spreadsheet). Each export is a GET -> blob -> temporary <a download>
// click, same pattern as SageExport.tsx's Sage CSV download. Each import is a file input -> the
// raw file text POSTed as-is (application/json or text/csv) -> the route's own validation runs
// server-side; this component never re-validates, it just relays the route's `{imported}`
// counts or `{error}` text verbatim, same as ApprovalRules.tsx's fetch+error style.

type ImportedCounts = {
  entities?: number;
  departments?: number;
  categories?: number;
  settings?: number;
};

function downloadBlob(blob: Blob, filename: string) {
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objectUrl);
}

function todayStamp(): string {
  return new Date().toISOString().slice(0, 10);
}

function summarizeImport(imported: ImportedCounts): string {
  const parts: string[] = [];
  if (imported.entities !== undefined) parts.push(`${imported.entities} entit${imported.entities === 1 ? "y" : "ies"}`);
  if (imported.departments !== undefined) parts.push(`${imported.departments} department${imported.departments === 1 ? "" : "s"}`);
  if (imported.categories !== undefined) parts.push(`${imported.categories} categor${imported.categories === 1 ? "y" : "ies"}`);
  if (imported.settings !== undefined) parts.push(`${imported.settings} setting${imported.settings === 1 ? "" : "s"}`);
  return parts.length > 0 ? `Imported: ${parts.join(", ")}.` : "Imported: nothing changed.";
}

export function ConfigurationPanel() {
  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <ExportCard
        title="Export configuration (JSON)"
        description="Downloads the full provisionable config — entities, departments, categories, and settings — as one JSON bundle. Use it to back up this instance's configuration or re-provision a new one."
        url="/api/admin/config"
        filename={() => `config-export-${todayStamp()}.json`}
      />
      <ImportCard
        title="Import configuration (JSON)"
        description="Uploads a JSON bundle exported above (or hand-written to the same shape) and upserts entities by code, departments by code, categories by name, and settings — additive only, nothing is deleted."
        url="/api/admin/config"
        accept=".json,application/json"
        contentType="application/json"
      />
      <ExportCard
        title="Export categories (CSV)"
        description="Downloads just the categories chart-of-accounts as a CSV, for maintaining in a spreadsheet."
        url="/api/admin/config?format=csv"
        filename={() => `categories-${todayStamp()}.csv`}
      />
      <ImportCard
        title="Import categories (CSV)"
        description="Uploads a categories CSV (same columns as the export above) and upserts categories by name. Touches only categories — entities, departments, and settings are left unchanged."
        url="/api/admin/config?format=csv"
        accept=".csv,text/csv"
        contentType="text/csv"
      />
    </div>
  );
}

function ExportCard({
  title,
  description,
  url,
  filename,
}: {
  title: string;
  description: string;
  url: string;
  filename: () => string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleExport() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(url);
      if (!res.ok) {
        const json = await res.json().catch(() => null);
        setError(json?.error ?? "Export failed");
        return;
      }
      const blob = await res.blob();
      downloadBlob(blob, filename());
    } catch {
      setError("Export failed — check your connection");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-xl bg-card p-4 shadow-sm">
      <h2 className="font-medium text-ink-1">{title}</h2>
      <p className="mt-2 text-sm text-ink-3">{description}</p>
      {error && <p className="mt-3 whitespace-pre-wrap rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}
      <div className="mt-3">
        <button
          type="button"
          disabled={busy}
          onClick={handleExport}
          className="rounded bg-brand px-3 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
        >
          {busy ? "Exporting…" : "Download"}
        </button>
      </div>
    </section>
  );
}

function ImportCard({
  title,
  description,
  url,
  accept,
  contentType,
}: {
  title: string;
  description: string;
  url: string;
  accept: string;
  contentType: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  async function handleFileChosen(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    // Always clear the input's value so choosing the same file twice in a row (e.g. re-trying
    // after fixing it) fires onChange again.
    if (inputRef.current) inputRef.current.value = "";
    if (!file) return;

    setBusy(true);
    setError(null);
    setSummary(null);
    try {
      const body = await file.text();
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": contentType },
        body,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || json === null) {
        setError(json?.error ?? "Import failed");
        return;
      }
      setSummary(summarizeImport(json.imported ?? {}));
    } catch {
      setError("Import failed — check your connection");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-xl bg-card p-4 shadow-sm">
      <h2 className="font-medium text-ink-1">{title}</h2>
      <p className="mt-2 text-sm text-ink-3">{description}</p>
      {error && <p className="mt-3 whitespace-pre-wrap rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}
      {summary && <p className="mt-3 rounded bg-green-50 p-2 text-sm text-green-800">{summary}</p>}
      <div className="mt-3">
        <input
          ref={inputRef}
          type="file"
          accept={accept}
          disabled={busy}
          onChange={handleFileChosen}
          className="text-sm text-ink-2 disabled:opacity-50"
        />
      </div>
    </section>
  );
}
