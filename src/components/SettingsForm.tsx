"use client";
import Link from "next/link";
import { useState } from "react";

type InitialSettings = { qcRegistered: string | null };

export function SettingsForm({ initialSettings }: { initialSettings: InitialSettings }) {
  const [qcRegistered, setQcRegistered] = useState(initialSettings.qcRegistered === "true");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    setError(null);
    const res = await fetch("/api/admin/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ qcRegistered }),
    });
    const data = await res.json().catch(() => null);
    setSaving(false);
    if (!res.ok || data === null) {
      return setError(data?.error ?? "Request failed — your session may have expired; reload the page.");
    }
    setSaved(true);
  }

  return (
    <form onSubmit={save} className="flex max-w-md flex-col gap-4">
      {error && <p className="rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={qcRegistered}
          onChange={(e) => { setQcRegistered(e.target.checked); setSaved(false); }}
        />
        QC registered (enables QST reclaim on Quebec receipts)
      </label>
      <p className="rounded bg-inset p-2 text-sm text-ink-2">
        Sage dimensions (entities and departments) moved to{" "}
        <Link href="/admin/dimensions" className="text-brand-link hover:underline">
          Admin → Sage dimensions
        </Link>
        .
      </p>
      <div className="flex items-center gap-3">
        <button
          disabled={saving}
          className="rounded bg-brand px-3 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save"}
        </button>
        {saved && <span className="text-sm text-status-success">Saved!</span>}
      </div>
    </form>
  );
}
