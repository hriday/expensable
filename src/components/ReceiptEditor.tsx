"use client";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { formatMoney } from "@/lib/format";

type TaxTypeString = "GST" | "HST" | "PST" | "QST" | "US_SALES_TAX" | "VAT" | "OTHER";

const TAX_TYPES: TaxTypeString[] = ["GST", "HST", "PST", "QST", "US_SALES_TAX", "VAT", "OTHER"];
const CA_PROVINCES = ["ON", "BC", "QC", "AB", "SK", "MB", "NB", "NL", "NS", "PE", "YT", "NT", "NU"];
const OTHER_JURISDICTIONS = ["US", "GB", "DE", "FR", "AU"];

export type ReceiptLineItemData = {
  id?: string;
  description: string;
  quantity: string | number;
  amount: string | number;
  categoryId: string | null;
};

export type ReceiptTaxData = {
  id?: string;
  type: TaxTypeString;
  amount: string | number;
  rate: string | number | null;
  registrationNumber: string | null;
  reclaimable?: boolean;
  // Plan 16 Task 4: true when this row was back-computed from the total + jurisdiction's
  // rate table rather than read off the receipt itself — drives the "Estimated" badge below.
  // Display-only: never sent back in a PATCH (a save that touches taxes at all always writes
  // fresh, non-inferred rows — see receipts.ts/updateReceipt).
  inferred?: boolean;
};

export type ReceiptEditorData = {
  id: string;
  // Plan 16 Task 3: which report (if any) this receipt is filed on — drives where a
  // successful save navigates to (an unfiled receipt returns to /receipts; a filed one
  // returns to its report).
  reportId: string | null;
  scanStatus: "PENDING" | "SCANNED" | "FAILED";
  scanError: string | null;
  merchant: string | null;
  merchantNormalized: string | null;
  purchaseDate: string | null;
  jurisdiction: string | null;
  currency: string | null;
  total: string | number | null;
  // Gratuity — already included in `total`. Null = no tip shown (never a 0-fill). Plan 15
  // Task 2.
  tip: string | number | null;
  reason: string | null;
  categoryId: string | null;
  tripId: string | null;
  fxRate: string | number | null;
  fxProvider: string | null;
  fxManual: boolean;
  homeAmount: string | number | null;
  taxWarnings: string[] | null;
  lineItems: ReceiptLineItemData[];
  taxes: ReceiptTaxData[];
};

type CategoryOption = { id: string; name: string };
type TripOption = { id: string; label: string; active: boolean };

function dateInputValue(d: string | null): string {
  if (!d) return "";
  return d.slice(0, 10);
}

function num(v: string | number | null | undefined): number {
  if (v === null || v === undefined || v === "") return 0;
  return typeof v === "number" ? v : Number(v);
}

function formState(receipt: ReceiptEditorData) {
  return {
    merchant: receipt.merchant ?? "",
    merchantNormalized: receipt.merchantNormalized ?? "",
    purchaseDate: dateInputValue(receipt.purchaseDate),
    jurisdiction: receipt.jurisdiction ?? "",
    currency: receipt.currency ?? "",
    total: receipt.total != null ? String(receipt.total) : "",
    tip: receipt.tip != null ? String(receipt.tip) : "",
    reason: receipt.reason ?? "",
    categoryId: receipt.categoryId ?? "",
    tripId: receipt.tripId ?? "",
    lineItems: receipt.lineItems.map((li) => ({
      description: li.description,
      quantity: String(li.quantity),
      amount: String(li.amount),
      categoryId: li.categoryId,
    })),
    taxes: receipt.taxes.map((t) => ({
      type: t.type,
      amount: String(t.amount),
      rate: t.rate != null ? String(t.rate) : "",
      registrationNumber: t.registrationNumber ?? "",
      reclaimable: t.reclaimable ?? false,
      inferred: t.inferred ?? false,
    })),
  };
}

type FormState = ReturnType<typeof formState>;

export function ReceiptEditor(props: {
  receipt: ReceiptEditorData;
  categories: CategoryOption[];
  trips: TripOption[];
  // Plan 15 Task 1: the owner may permanently delete this receipt, but only while it's
  // unfiled (reportId: null) — a filed receipt must be removed from its report first (the
  // existing "Remove" control in ReportDetail), so a report's totals never change out from
  // under it via this path. Precomputed by the page (owner check + reportId === null) so
  // this component doesn't need to know about report state at all.
  canDelete: boolean;
}) {
  const router = useRouter();
  const [receipt, setReceipt] = useState(props.receipt);
  const [trips, setTrips] = useState(props.trips);
  const [form, setForm] = useState<FormState>(() => formState(props.receipt));
  const [saving, setSaving] = useState(false);
  // Plan 16 Task 3 (user report: "silently saves"): a brief inline acknowledgement shown
  // immediately on a successful save, before the ~700ms delayed navigation away from the
  // page — follows the SettingsForm/ApprovalRules "Saved!" convention.
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [markComplete, setMarkComplete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  // Plan 16 Task 3 fix round (Minor): holds the post-save navigation timer's id so it can be
  // cleared-before-reschedule (two saves within 700ms must not queue two navigations) and
  // cancelled on unmount (the user manually navigating away within the 700ms window must not
  // have a stale timer yank them back with a delayed router.push).
  const saveNavigateTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (saveNavigateTimer.current) clearTimeout(saveNavigateTimer.current);
    };
  }, []);

  const [showNewTrip, setShowNewTrip] = useState(false);
  const [newTrip, setNewTrip] = useState({ name: "", destination: "", startDate: "", endDate: "" });
  const [newTripError, setNewTripError] = useState<string | null>(null);
  const [creatingTrip, setCreatingTrip] = useState(false);

  const [jurisdictionCustom, setJurisdictionCustom] = useState(
    () => !!form.jurisdiction && ![...CA_PROVINCES, ...OTHER_JURISDICTIONS].includes(form.jurisdiction)
  );

  const [fxManualEntry, setFxManualEntry] = useState(receipt.fxManual);
  const [manualFxRate, setManualFxRate] = useState(receipt.fxRate != null ? String(receipt.fxRate) : "");

  // Snapshot of the last-loaded-or-saved state, used to diff the form so the PATCH
  // body only carries fields the user actually changed (see save()).
  const [snapshot, setSnapshot] = useState<FormState>(() => formState(props.receipt));
  const [fxRateSnapshot, setFxRateSnapshot] = useState(receipt.fxRate != null ? String(receipt.fxRate) : "");

  const isForeign = form.currency.trim().toUpperCase() !== "CAD" && form.currency.trim() !== "";

  const taxWarnings = useMemo(() => receipt.taxWarnings ?? [], [receipt.taxWarnings]);

  // Plan 22 Task 5: the picker shows active trips (plus whichever trip is currently assigned
  // to this receipt, even if it's since gone inactive — it must stay selectable) ungrouped at
  // the top, with the rest tucked under a "Past trips" optgroup rather than cluttering the
  // default list.
  const shownTripIds = useMemo(
    () => new Set(trips.filter((t) => t.active || t.id === receipt.tripId).map((t) => t.id)),
    [trips, receipt.tripId]
  );
  const activeTrips = useMemo(() => trips.filter((t) => shownTripIds.has(t.id)), [trips, shownTripIds]);
  const pastTrips = useMemo(() => trips.filter((t) => !shownTripIds.has(t.id)), [trips, shownTripIds]);

  function updateLineItem(i: number, patch: Partial<FormState["lineItems"][number]>) {
    setForm((f) => ({
      ...f,
      lineItems: f.lineItems.map((li, idx) => (idx === i ? { ...li, ...patch } : li)),
    }));
  }

  function addLineItem() {
    setForm((f) => ({
      ...f,
      lineItems: [...f.lineItems, { description: "", quantity: "1", amount: "0", categoryId: null }],
    }));
  }

  function removeLineItem(i: number) {
    setForm((f) => ({ ...f, lineItems: f.lineItems.filter((_, idx) => idx !== i) }));
  }

  function updateTax(i: number, patch: Partial<FormState["taxes"][number]>) {
    setForm((f) => ({
      ...f,
      taxes: f.taxes.map((t, idx) => (idx === i ? { ...t, ...patch } : t)),
    }));
  }

  function addTax() {
    setForm((f) => ({
      ...f,
      taxes: [...f.taxes, { type: "OTHER", amount: "0", rate: "", registrationNumber: "", reclaimable: false, inferred: false }],
    }));
  }

  function removeTax(i: number) {
    setForm((f) => ({ ...f, taxes: f.taxes.filter((_, idx) => idx !== i) }));
  }

  async function createTrip() {
    setNewTripError(null);
    if (!newTrip.name.trim()) {
      setNewTripError("name is required");
      return;
    }
    setCreatingTrip(true);
    try {
      const res = await fetch("/api/trips", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: newTrip.name.trim(),
          destination: newTrip.destination.trim() || undefined,
          startDate: newTrip.startDate || undefined,
          endDate: newTrip.endDate || undefined,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setNewTripError(data?.error ?? "could not create trip");
        return;
      }
      setTrips((ts) => [{ id: data.trip.id, label: data.trip.label, active: data.trip.active }, ...ts]);
      setForm((f) => ({ ...f, tripId: data.trip.id }));
      setShowNewTrip(false);
      setNewTrip({ name: "", destination: "", startDate: "", endDate: "" });
    } finally {
      setCreatingTrip(false);
    }
  }

  function isCompleteForManualEntry(): boolean {
    const merchantOk = form.merchant.trim() !== "";
    const totalOk = num(form.total) > 0;
    const currencyOk = /^[A-Z]{3}$/.test(form.currency.trim().toUpperCase());
    const dateOk = form.purchaseDate !== "";
    return merchantOk && totalOk && currencyOk && dateOk;
  }

  async function save() {
    if (markComplete && !isCompleteForManualEntry()) {
      setError("Manual entry requires merchant, a positive total, currency, and purchase date.");
      return;
    }

    setSaving(true);
    setError(null);
    setSaved(false);

    // Only send scalar fields that actually changed from the last-loaded-or-saved
    // snapshot — an always-full payload would pollute the receipt.edit audit
    // "changed" list and trigger spurious FX re-enqueues on unrelated saves.
    const body: Record<string, unknown> = {};
    if (form.merchant !== snapshot.merchant) body.merchant = form.merchant;
    if (form.merchantNormalized !== snapshot.merchantNormalized) body.merchantNormalized = form.merchantNormalized;
    if (form.purchaseDate !== snapshot.purchaseDate) body.purchaseDate = form.purchaseDate || null;
    if (form.jurisdiction !== snapshot.jurisdiction) body.jurisdiction = form.jurisdiction || null;
    if (form.currency !== snapshot.currency) body.currency = form.currency.trim().toUpperCase();
    if (form.total !== snapshot.total) body.total = num(form.total);
    if (form.tip !== snapshot.tip) body.tip = form.tip.trim() === "" ? null : num(form.tip);
    if (form.reason !== snapshot.reason) body.reason = form.reason;
    if (form.categoryId !== snapshot.categoryId) body.categoryId = form.categoryId || null;
    if (form.tripId !== snapshot.tripId) body.tripId = form.tripId || null;

    if (JSON.stringify(form.lineItems) !== JSON.stringify(snapshot.lineItems)) {
      body.lineItems = form.lineItems.map((li) => ({
        description: li.description,
        quantity: num(li.quantity),
        amount: num(li.amount),
        categoryId: li.categoryId || null,
      }));
    }
    if (JSON.stringify(form.taxes) !== JSON.stringify(snapshot.taxes)) {
      body.taxes = form.taxes.map((t) => ({
        type: t.type,
        amount: num(t.amount),
        rate: t.rate === "" ? null : num(t.rate),
        registrationNumber: t.registrationNumber || null,
      }));
    }
    if (fxManualEntry && manualFxRate.trim() !== "" && manualFxRate !== fxRateSnapshot) {
      body.fxRate = num(manualFxRate);
    }
    if (markComplete) {
      body.markScanned = true;
    }

    try {
      const res = await fetch(`/api/receipts/${receipt.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "save failed");
        return;
      }
      const updated: ReceiptEditorData = { ...receipt, ...data.receipt };
      const updatedForm = formState(updated);
      setReceipt(updated);
      setForm(updatedForm);
      setSnapshot(updatedForm);
      setFxManualEntry(updated.fxManual);
      setManualFxRate(updated.fxRate != null ? String(updated.fxRate) : "");
      setFxRateSnapshot(updated.fxRate != null ? String(updated.fxRate) : "");
      setMarkComplete(false);
      setSaved(true);
      router.refresh();
      // Plan 16 Task 3: acknowledge immediately ("Saved ✓" above), then leave the editor -
      // an unfiled receipt has nowhere else to go but the receipts list; a filed one returns
      // to its report. The short delay gives the acknowledgement a moment to actually be
      // seen before the page navigates away.
      // Fix round (Minor): clear any still-pending timer from an earlier save before
      // scheduling a new one, so two saves within 700ms can't queue two navigations.
      if (saveNavigateTimer.current) clearTimeout(saveNavigateTimer.current);
      saveNavigateTimer.current = setTimeout(() => {
        saveNavigateTimer.current = null;
        // Unfiled receipts live on the home page (there is no /receipts index route —
        // caught navigating to a 404 in the live browser pass).
        router.push(updated.reportId ? `/reports/${updated.reportId}` : "/");
      }, 700);
    } catch {
      setError("save failed — check your connection");
    } finally {
      setSaving(false);
    }
  }

  async function deleteThisReceipt() {
    if (!window.confirm("Delete this receipt? This permanently removes it and its image — it cannot be undone.")) {
      return;
    }
    setDeleting(true);
    setError(null);
    try {
      const res = await fetch(`/api/receipts/${receipt.id}`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setError(data?.error ?? "could not delete receipt");
        return;
      }
      router.push("/");
    } catch {
      setError("could not delete receipt — check your connection");
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="space-y-6">
      {receipt.scanStatus === "FAILED" && (
        <div className="rounded-xl bg-red-50 p-4 text-sm text-red-800">
          <p className="font-medium">
            Automatic scanning failed: {receipt.scanError ?? "unknown error"}. Enter the details manually.
          </p>
          <label className="mt-2 flex items-center gap-2">
            <input
              type="checkbox"
              checked={markComplete}
              onChange={(e) => setMarkComplete(e.target.checked)}
            />
            Mark as complete
          </label>
        </div>
      )}

      {taxWarnings.length > 0 && (
        <div className="rounded-xl bg-amber-50 p-4 text-sm text-amber-800">
          <p className="font-medium">Tax warnings</p>
          <ul className="mt-1 list-disc pl-5">
            {taxWarnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      {/* Details */}
      <section className="rounded-xl bg-card p-4 shadow-sm">
        <h2 className="text-sm font-semibold text-ink-1">Details</h2>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="text-sm text-ink-2">
            Merchant
            <input
              className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={form.merchant}
              onChange={(e) => setForm((f) => ({ ...f, merchant: e.target.value }))}
            />
          </label>
          <label className="text-sm text-ink-2">
            Normalized merchant
            <input
              className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={form.merchantNormalized}
              onChange={(e) => setForm((f) => ({ ...f, merchantNormalized: e.target.value }))}
            />
          </label>
          <label className="text-sm text-ink-2">
            Purchase date
            <input
              type="date"
              className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={form.purchaseDate}
              onChange={(e) => setForm((f) => ({ ...f, purchaseDate: e.target.value }))}
            />
          </label>
          <label className="text-sm text-ink-2">
            Jurisdiction
            <select
              className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={jurisdictionCustom ? "__custom__" : form.jurisdiction}
              onChange={(e) => {
                if (e.target.value === "__custom__") {
                  setJurisdictionCustom(true);
                  return;
                }
                setJurisdictionCustom(false);
                setForm((f) => ({ ...f, jurisdiction: e.target.value }));
              }}
            >
              <option value="">— none —</option>
              <optgroup label="Canada">
                {CA_PROVINCES.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Other">
                {OTHER_JURISDICTIONS.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
                <option value="__custom__">Custom…</option>
              </optgroup>
            </select>
            {jurisdictionCustom && (
              <input
                className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1 uppercase"
                maxLength={2}
                placeholder="2-letter code"
                value={form.jurisdiction}
                onChange={(e) => setForm((f) => ({ ...f, jurisdiction: e.target.value.toUpperCase() }))}
              />
            )}
          </label>
          <label className="text-sm text-ink-2">
            Currency
            <input
              className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1 uppercase"
              maxLength={3}
              value={form.currency}
              onChange={(e) => setForm((f) => ({ ...f, currency: e.target.value.toUpperCase() }))}
            />
          </label>
          <label className="text-sm text-ink-2">
            Total
            <input
              type="number"
              step="0.01"
              className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={form.total}
              onChange={(e) => setForm((f) => ({ ...f, total: e.target.value }))}
            />
          </label>
          <label className="text-sm text-ink-2">
            Tip
            <input
              type="number"
              step="0.01"
              min="0"
              placeholder="— none —"
              className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={form.tip}
              onChange={(e) => setForm((f) => ({ ...f, tip: e.target.value }))}
            />
            {form.tip.trim() !== "" && (
              <span className="mt-1 block text-xs text-ink-3">
                Tip {formatMoney(num(form.tip), form.currency.trim() || "CAD")} (already included in Total)
              </span>
            )}
          </label>
          <label className="text-sm text-ink-2">
            Category
            <select
              className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={form.categoryId}
              onChange={(e) => setForm((f) => ({ ...f, categoryId: e.target.value }))}
            >
              <option value="">— none —</option>
              {props.categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <span className="mt-1 block text-xs text-ink-3">Required before submitting.</span>
          </label>
          <label className="text-sm text-ink-2">
            Trip
            <select
              className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
              value={showNewTrip ? "__new__" : form.tripId}
              onChange={(e) => {
                if (e.target.value === "__new__") {
                  setShowNewTrip(true);
                  return;
                }
                setForm((f) => ({ ...f, tripId: e.target.value }));
              }}
            >
              <option value="">— none —</option>
              {activeTrips.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.label}
                </option>
              ))}
              {pastTrips.length > 0 && (
                <optgroup label="Past trips">
                  {pastTrips.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </optgroup>
              )}
              <option value="__new__">New trip…</option>
            </select>
          </label>
        </div>

        {showNewTrip && (
          <div className="mt-3 rounded-lg border border-dashed border-line p-3">
            <p className="text-sm font-medium text-ink-2">New trip</p>
            {newTripError && <p className="mt-1 text-sm text-status-danger">{newTripError}</p>}
            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              <input
                placeholder="Name"
                className="rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={newTrip.name}
                onChange={(e) => setNewTrip((t) => ({ ...t, name: e.target.value }))}
              />
              <input
                placeholder="Destination (optional)"
                className="rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={newTrip.destination}
                onChange={(e) => setNewTrip((t) => ({ ...t, destination: e.target.value }))}
              />
              <input
                type="date"
                className="rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={newTrip.startDate}
                onChange={(e) => setNewTrip((t) => ({ ...t, startDate: e.target.value }))}
              />
              <input
                type="date"
                className="rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={newTrip.endDate}
                onChange={(e) => setNewTrip((t) => ({ ...t, endDate: e.target.value }))}
              />
            </div>
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                disabled={creatingTrip}
                onClick={createTrip}
                className="rounded bg-brand px-3 py-1.5 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
              >
                {creatingTrip ? "Creating…" : "Create trip"}
              </button>
              <button
                type="button"
                onClick={() => setShowNewTrip(false)}
                className="rounded px-3 py-1.5 text-sm text-ink-2 hover:bg-inset"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        <label className="mt-3 block text-sm text-ink-2">
          Reason
          <textarea
            className="mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1"
            rows={2}
            value={form.reason}
            onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))}
          />
          <span className="mt-1 block text-xs text-ink-3">Required before submitting.</span>
        </label>
      </section>

      {/* Line items */}
      <section className="rounded-xl bg-card p-4 shadow-sm">
        <h2 className="text-sm font-semibold text-ink-1">Line items</h2>
        <div className="mt-3 space-y-2">
          {form.lineItems.map((li, i) => (
            <div key={i} className="flex items-center gap-2">
              <input
                placeholder="Description"
                className="flex-1 rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={li.description}
                onChange={(e) => updateLineItem(i, { description: e.target.value })}
              />
              <input
                type="number"
                step="0.001"
                placeholder="Qty"
                className="w-20 rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={li.quantity}
                onChange={(e) => updateLineItem(i, { quantity: e.target.value })}
              />
              <input
                type="number"
                step="0.01"
                placeholder="Amount"
                className="w-28 rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={li.amount}
                onChange={(e) => updateLineItem(i, { amount: e.target.value })}
              />
              <button
                type="button"
                onClick={() => removeLineItem(i)}
                className="text-sm text-status-danger hover:underline"
              >
                Remove
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={addLineItem}
          className="mt-3 rounded px-3 py-1.5 text-sm font-medium text-brand-link hover:bg-brand-surface"
        >
          + Add line item
        </button>
      </section>

      {/* Taxes */}
      <section className="rounded-xl bg-card p-4 shadow-sm">
        <h2 className="text-sm font-semibold text-ink-1">Taxes</h2>
        <div className="mt-3 space-y-2">
          {form.taxes.map((t, i) => (
            <div key={i} className="flex items-center gap-2">
              <select
                className="w-32 rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={t.type}
                onChange={(e) => updateTax(i, { type: e.target.value as TaxTypeString })}
              >
                {TAX_TYPES.map((tt) => (
                  <option key={tt} value={tt}>
                    {tt}
                  </option>
                ))}
              </select>
              <input
                type="number"
                step="0.01"
                placeholder="Amount"
                className="w-28 rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={t.amount}
                onChange={(e) => updateTax(i, { amount: e.target.value })}
              />
              <input
                type="number"
                step="0.00001"
                placeholder="Rate"
                className="w-24 rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={t.rate}
                onChange={(e) => updateTax(i, { rate: e.target.value })}
              />
              <input
                placeholder="Registration #"
                className="flex-1 rounded border border-line bg-card p-2 text-sm text-ink-1"
                value={t.registrationNumber ?? ""}
                onChange={(e) => updateTax(i, { registrationNumber: e.target.value })}
              />
              {t.reclaimable && (
                <span className="rounded-full bg-brand-surface px-2 py-0.5 text-xs font-medium text-brand">
                  ITC
                </span>
              )}
              {t.inferred && (
                <span className="rounded-full bg-inset px-2 py-0.5 text-xs font-medium text-ink-2">
                  Estimated
                </span>
              )}
              <button
                type="button"
                onClick={() => removeTax(i)}
                className="text-sm text-status-danger hover:underline"
              >
                Remove
              </button>
            </div>
          ))}
        </div>
        <button
          type="button"
          onClick={addTax}
          className="mt-3 rounded px-3 py-1.5 text-sm font-medium text-brand-link hover:bg-brand-surface"
        >
          + Add tax
        </button>
      </section>

      {/* FX */}
      {isForeign && (
        <section className="rounded-xl bg-card p-4 shadow-sm">
          <h2 className="text-sm font-semibold text-ink-1">Foreign exchange</h2>
          <div className="mt-3 text-sm text-ink-2">
            {!fxManualEntry ? (
              <p>
                Rate: {receipt.fxRate != null ? Number(receipt.fxRate).toFixed(6) : "pending"}
                {receipt.fxProvider ? ` (${receipt.fxProvider})` : ""}
              </p>
            ) : (
              <label className="block">
                Rate (1 {form.currency || "unit"} = ? CAD)
                <input
                  type="number"
                  step="0.000001"
                  className="mt-1 w-40 rounded border border-line bg-card p-2 text-sm text-ink-1"
                  value={manualFxRate}
                  onChange={(e) => setManualFxRate(e.target.value)}
                />
              </label>
            )}
            <label className="mt-2 flex items-center gap-2">
              <input
                type="checkbox"
                checked={fxManualEntry}
                onChange={(e) => setFxManualEntry(e.target.checked)}
              />
              Enter rate manually
            </label>
            <p className="mt-2 text-xs text-ink-3">
              CAD equivalent:{" "}
              {receipt.homeAmount != null ? formatMoney(receipt.homeAmount, "CAD") : "rate pending"}
            </p>
          </div>
        </section>
      )}

      {error && <p className="rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      <div className="flex items-center gap-3">
        <button
          type="button"
          disabled={saving}
          onClick={save}
          className="rounded bg-brand px-4 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save"}
        </button>
        {saved && <span className="text-sm text-status-success">Saved ✓</span>}
        {props.canDelete && (
          <button
            type="button"
            disabled={deleting}
            onClick={deleteThisReceipt}
            className="rounded px-4 py-2 text-sm font-medium text-status-danger hover:bg-red-50 hover:text-red-700 disabled:opacity-50"
          >
            {deleting ? "Deleting…" : "Delete receipt"}
          </button>
        )}
      </div>
    </div>
  );
}
