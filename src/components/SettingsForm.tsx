"use client";
import Link from "next/link";
import { useState } from "react";

type InitialSettings = { qcRegistered: string | null; homeCurrency: string | null };

// A short list of common reporting currencies for the picker. The org's stored value is always
// included (prepended if it isn't already here), so an existing/exotic setting is never dropped.
const COMMON_CURRENCIES = ["CAD", "USD", "EUR", "GBP", "AUD", "NZD", "CHF", "JPY", "SGD", "HKD"];

export function SettingsForm({ initialSettings }: { initialSettings: InitialSettings }) {
  const [qcRegistered, setQcRegistered] = useState(initialSettings.qcRegistered === "true");
  const initialCurrency = initialSettings.homeCurrency ?? "CAD";
  const [homeCurrency, setHomeCurrency] = useState(initialCurrency);
  const currencyOptions = COMMON_CURRENCIES.includes(initialCurrency)
    ? COMMON_CURRENCIES
    : [initialCurrency, ...COMMON_CURRENCIES];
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
      body: JSON.stringify({ qcRegistered, homeCurrency }),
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
      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium">Reporting currency</span>
        <select
          value={homeCurrency}
          onChange={(e) => { setHomeCurrency(e.target.value); setSaved(false); }}
          className="max-w-[10rem] rounded border border-line bg-card px-2 py-1.5 text-sm"
        >
          {currencyOptions.map((c) => (
            <option key={c} value={c}>{c}</option>
          ))}
        </select>
        <span className="text-xs text-ink-3">
          The currency every receipt converts to and reports total in.
        </span>
      </label>
      {homeCurrency !== "CAD" && (
        <p className="rounded border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800">
          Heads up: a non-CAD reporting currency isn&apos;t fully supported by the export paths yet.
          Live API sync (QuickBooks Online, Xero, Sage Intacct, NetSuite) requires CAD and will
          refuse to post, and the Sage Intacct CSV still labels amounts CAD. FX conversion and
          report totals do honor this setting. Full multi-currency export support is planned.
        </p>
      )}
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
