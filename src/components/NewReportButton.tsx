"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";

export function NewReportButton() {
  const router = useRouter();
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function create() {
    const name = window.prompt("Report name");
    if (!name || !name.trim()) return;

    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/reports", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim() }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "could not create report");
        return;
      }
      router.push(`/reports/${data.report.id}`);
    } catch {
      setError("could not create report — check your connection");
    } finally {
      setCreating(false);
    }
  }

  return (
    <div className="text-right">
      <button
        type="button"
        disabled={creating}
        onClick={create}
        className="rounded bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
      >
        {creating ? "Creating…" : "New report"}
      </button>
      {error && <p className="mt-1 text-xs text-status-danger">{error}</p>}
    </div>
  );
}
