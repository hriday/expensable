"use client";
import { useMemo, useState } from "react";

// Plan 18 Task 2: mirrors this default in src/lib/sage.ts's DEFAULT_EXEMPT_TAX_DETAIL
// exactly (a UI-only placeholder string, not imported — sage.ts pulls in server-only deps
// like `db` that don't belong in a client bundle) - keep the two in sync if it ever changes.
const DEFAULT_EXEMPT_TAX_DETAIL_PLACEHOLDER = "GST Exempt Purchase";

// Plan 20: mirrors DEFAULT_BILL_NO_TEMPLATE + renderBillNoTemplate in src/lib/sage.ts, same
// "small enough to duplicate rather than import a server-only module" reasoning as above -
// keep both in sync if the token syntax or default ever changes.
const DEFAULT_BILL_NO_TEMPLATE_PLACEHOLDER = "{YYYYMMDD}-{SEQ}-EXP";
function renderBillNoPreview(template: string): string {
  const today = new Date();
  const yyyymmdd = `${today.getUTCFullYear()}${String(today.getUTCMonth() + 1).padStart(2, "0")}${String(today.getUTCDate()).padStart(2, "0")}`;
  return template.replace(/\{YYYYMMDD\}/g, yyyymmdd).replace(/\{SEQ\}/g, "000");
}

/**
 * Shared "Export settings" card for the Sage export's two tax-detail names (Plan 18) and the
 * BILL_NO template (Plan 20, revised mid-flight to be finance-customizable - user: "in the
 * sage export, the bill number needs to be changed"). Surfaced on BOTH Admin → Sage
 * dimensions and Finance → Sage export settings (renamed from "Approval rules" in Plan 23
 * batch 5, when the approval-threshold fields moved off this page to Admin → Settings) -
 * both save through the same route, `/api/finance/rules`
 * (`requireRole("FINANCE","ADMIN")`, so an admin viewing it on the dimensions page can save
 * it too); `/api/admin/settings` also accepts all three keys as a parallel, ADMIN-only path,
 * but this shared component always uses the finance route so there's exactly one save
 * codepath regardless of which page renders it.
 *
 * A blank field on submit is simply omitted from the PATCH body (never sent as "") - none of
 * the three keys support an empty-string "clear" value (see settings.ts: not in
 * CLEARABLE_KEYS, setSetting rejects "" outright for all three), so leaving a field blank just
 * leaves the stored value untouched.
 */
export function SageExportSettingsCard({
  initialTaxable,
  initialExempt,
  initialBillNoTemplate,
}: {
  initialTaxable: string | null;
  initialExempt: string | null;
  initialBillNoTemplate: string | null;
}) {
  const [taxable, setTaxable] = useState(initialTaxable ?? "");
  const [exempt, setExempt] = useState(initialExempt ?? "");
  const [billNoTemplate, setBillNoTemplate] = useState(initialBillNoTemplate ?? "");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Live preview (Plan 20): renders whatever the user has currently typed (or the default,
  // if the field is blank) against TODAY's date and an example seq of "000" - an honest
  // EXAMPLE, not a guaranteed exact next number (the real next seq depends on how many bills
  // have already been assigned today, which this preview deliberately doesn't query for).
  const preview = useMemo(
    () => renderBillNoPreview(billNoTemplate.trim() || DEFAULT_BILL_NO_TEMPLATE_PLACEHOLDER),
    [billNoTemplate]
  );

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    setError(null);
    const body: Record<string, string> = {};
    if (taxable.trim() !== "") body.sageTaxDetailTaxable = taxable.trim();
    if (exempt.trim() !== "") body.sageTaxDetailExempt = exempt.trim();
    if (billNoTemplate.trim() !== "") body.sageBillNoTemplate = billNoTemplate.trim();
    try {
      const res = await fetch("/api/finance/rules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "Request failed — your session may have expired; reload the page.");
        return;
      }
      setSaved(true);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section>
      <h2 className="mb-2 text-lg font-semibold text-ink-1">Export settings</h2>
      <p className="mb-3 text-sm text-ink-3">
        Sage TAX_DETAILID names and BILL_NO format stamped on every exported line. The taxable
        tax detail name is required before any receipt carrying tax can export — leave it
        unset and a taxed export blocks with an error pointing back here. The exempt name
        defaults to &quot;{DEFAULT_EXEMPT_TAX_DETAIL_PLACEHOLDER}&quot; when left blank. The
        BILL_NO template must contain <code>{"{SEQ}"}</code> and defaults to{" "}
        <code>{DEFAULT_BILL_NO_TEMPLATE_PLACEHOLDER}</code> when left blank — a bill number is
        assigned once, at first export, and never changes afterward even if you edit the
        template later.
      </p>
      {error && <p className="mb-3 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}
      <form onSubmit={save} className="flex max-w-md flex-col gap-4">
        <label className="text-sm text-ink-2">
          Taxable tax detail name
          <input
            className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
            value={taxable}
            onChange={(e) => {
              setTaxable(e.target.value);
              setSaved(false);
            }}
            placeholder="e.g. GST Taxable Purchase"
          />
        </label>
        <label className="text-sm text-ink-2">
          Exempt tax detail name
          <input
            className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
            value={exempt}
            onChange={(e) => {
              setExempt(e.target.value);
              setSaved(false);
            }}
            placeholder={DEFAULT_EXEMPT_TAX_DETAIL_PLACEHOLDER}
          />
        </label>
        <label className="text-sm text-ink-2">
          BILL_NO template
          <input
            className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
            value={billNoTemplate}
            onChange={(e) => {
              setBillNoTemplate(e.target.value);
              setSaved(false);
            }}
            placeholder={DEFAULT_BILL_NO_TEMPLATE_PLACEHOLDER}
          />
          <span className="mt-1 block text-xs text-ink-3">
            Example (today, first bill of the day): <span className="font-mono">{preview}</span>
          </span>
        </label>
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
    </section>
  );
}
