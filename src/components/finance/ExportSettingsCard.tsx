"use client";
import { useMemo, useState } from "react";
import type { ExportSettingsCardProps } from "@/lib/export/settings-card-props";

// Spec E Task 10: the clean, configSchema-driven replacement for the old hand-coded
// SageExportSettingsCard. ONE card renders every export target's settings form from the
// resolved adapter's `configSchema` (passed in from the server — see settings-card-props.ts,
// which keeps this "use client" module free of the db-importing adapter/registry modules).
//
// Layout: a target header + one-line description, then the config controls in labelled groups
// — for Sage, its text fields grouped with the two reserved dimension fields shown disabled in
// a separate "Reserved" group (they set nothing today — LOCATION_ID/DEPT_ID always come from
// the receipt); for a generic-CSV target, a rich column mapper (add/remove/reorder rows of
// field-select + header-input) plus a compact format group and a "Load defaults" preset
// button. Save POSTs { targetId, config } to /api/finance/rules, where the adapter validates
// it before persisting exportConfig[targetId].

// Reserved-but-inert config keys (Sage's LOCATION_ID/DEPT_ID fallbacks are not wired up yet —
// see adapters/sage-intacct.ts). Rendered disabled in a "Reserved" group so finance sees they
// exist without being able to set a value that silently does nothing.
const RESERVED_KEYS = new Set(["locationId", "deptId"]);

// Live BILL_NO preview (mirrors the old card): renders the currently-typed template against
// today's date with an example sequence of "000". Purely a display aid; the real next
// sequence is assigned server-side at export time.
const DEFAULT_BILL_NO_TEMPLATE_PLACEHOLDER = "{YYYYMMDD}-{SEQ}-EXP";
function renderBillNoPreview(template: string): string {
  const today = new Date();
  const yyyymmdd = `${today.getUTCFullYear()}${String(today.getUTCMonth() + 1).padStart(2, "0")}${String(
    today.getUTCDate()
  ).padStart(2, "0")}`;
  return template.replace(/\{YYYYMMDD\}/g, yyyymmdd).replace(/\{SEQ\}/g, "000");
}

const INPUT_CLASS = "mt-1 w-full rounded border border-line bg-card p-2 text-sm text-ink-1";
const LABEL_CLASS = "block text-sm text-ink-2";
const GROUP_CLASS = "rounded-xl border border-line bg-card p-4";

type Column = { field: string; header: string };

function asColumns(value: unknown): Column[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null)
    .map((c) => ({ field: String(c.field ?? ""), header: String(c.header ?? "") }));
}

// QuickBooks live config's accountOverrides is a Record<glCode, accountId> — edited here as an
// array of pairs (same add/remove/edit-row UX as the generic-CSV column mapper above), folded
// back into an object only at save time (buildLivePatch, inside the "live" branch below).
type OverridePair = { glCode: string; accountId: string };

function asOverridePairs(value: unknown): OverridePair[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
  return Object.entries(value as Record<string, unknown>).map(([glCode, accountId]) => ({
    glCode,
    accountId: typeof accountId === "string" ? accountId : String(accountId ?? ""),
  }));
}

export function ExportSettingsCard({
  targetId,
  targetLabel,
  targetDescription,
  kind,
  configSchema,
  initialConfig,
  presetConfig,
  columnFieldOptions,
}: ExportSettingsCardProps) {
  const [config, setConfig] = useState<Record<string, unknown>>(initialConfig);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Called unconditionally (rules-of-hooks) even for a live target — config.columns is simply
  // absent there (initialConfig is {}) and asColumns(undefined) safely returns [].
  const columns = useMemo(() => asColumns(config.columns), [config.columns]);
  // Same rationale, for the live target's accountOverrides (see OverridePair above) — an empty
  // array for every non-live target, since their initialConfig never has this key.
  const [overridePairs, setOverridePairs] = useState<OverridePair[]>(() => asOverridePairs(initialConfig.accountOverrides));

  // Live target (quickbooks-online or xero-online): no downloadable-file config — this is the
  // real live-connector config form (payee mode, tax/account defaults, GL-code → account
  // overrides), saved via the same POST /api/finance/rules route the CSV form below uses
  // (adapter-validated). Placed after every hook call above so no hook is ever called
  // conditionally; `update` (used below) is a hoisted function declaration, safe to call here
  // even though it's defined later in this component's source.
  //
  // Field set is keyed off targetId rather than duplicated into a second component: both live
  // adapters' configs share the same payeeMode + accountOverrides shape, differing only in the
  // single-payee id field name (QBO: singleVendorId, Xero: singleContactId), the tax field name
  // (QBO: defaultTaxCodeId, Xero: defaultTaxType), and QBO's extra apAccountId field, which Xero
  // has no equivalent of.
  if (kind === "live") {
    const isXero = targetId === "xero-online";
    const providerLabel = isXero ? "Xero" : "QuickBooks";
    const payeeNoun = isXero ? "contact" : "vendor";
    const recordNounPlural = isXero ? "invoices" : "Bills";
    const singleIdKey = isXero ? "singleContactId" : "singleVendorId";
    const singleIdLabel = isXero ? "Single contact id" : "Single vendor id";
    const singleIdHelp = isXero
      ? "Required in single-contact mode: the Xero ContactID every invoice is posted to."
      : "Required in single-vendor mode: the QuickBooks Vendor Id every Bill is posted to.";
    const taxKey = isXero ? "defaultTaxType" : "defaultTaxCodeId";
    const taxLabel = isXero ? "Default tax type" : "Default tax code id";
    const taxHelp = isXero
      ? "Optional Xero TaxType applied to every invoice line (defaults to NONE)."
      : "Optional QuickBooks TaxCode applied to every Bill line.";
    const overrideValueLabel = isXero ? "Xero account code" : "QuickBooks account id";
    const overrideHelp = isXero
      ? "Maps a receipt's GL code straight to a Xero account code, skipping the auto-match by account number/name."
      : "Maps a receipt's GL code straight to a QuickBooks account id, skipping the auto-match by account number/name.";

    const payeeMode = typeof config.payeeMode === "string" && config.payeeMode !== "" ? config.payeeMode : "per-employee";
    const singleId = typeof config[singleIdKey] === "string" ? (config[singleIdKey] as string) : "";
    const taxValue = typeof config[taxKey] === "string" ? (config[taxKey] as string) : "";
    const apAccountId = typeof config.apAccountId === "string" ? config.apAccountId : "";

    const addOverride = () => {
      setOverridePairs((prev) => [...prev, { glCode: "", accountId: "" }]);
      setSaved(false);
    };
    const removeOverride = (i: number) => {
      setOverridePairs((prev) => prev.filter((_, idx) => idx !== i));
      setSaved(false);
    };
    const updateOverride = (i: number, patch: Partial<OverridePair>) => {
      setOverridePairs((prev) => prev.map((p, idx) => (idx === i ? { ...p, ...patch } : p)));
      setSaved(false);
    };

    // Always includes payeeMode (the adapter's validateConfig requires it on every save — the
    // rules route validates this raw patch BEFORE merging it onto the stored config, so a save
    // that omitted it would fail validation even though a value was saved earlier). Text fields
    // follow the same "blank means leave whatever's stored untouched" convention as buildPatch
    // below, except the single-payee id field, which is always sent while in single mode so a
    // blank value surfaces the adapter's own "required in single payee mode" error inline
    // instead of silently keeping a stale id.
    function buildLivePatch(): Record<string, unknown> {
      const patch: Record<string, unknown> = { payeeMode };
      const single = singleId.trim();
      if (payeeMode === "single" || single !== "") patch[singleIdKey] = single;
      const tax = taxValue.trim();
      if (tax !== "") patch[taxKey] = tax;
      if (!isXero) {
        const ap = apAccountId.trim();
        if (ap !== "") patch.apAccountId = ap;
      }
      const overrides: Record<string, string> = {};
      for (const pair of overridePairs) {
        const glCode = pair.glCode.trim();
        const accountId = pair.accountId.trim();
        if (glCode !== "" && accountId !== "") overrides[glCode] = accountId;
      }
      if (Object.keys(overrides).length > 0) patch.accountOverrides = overrides;
      return patch;
    }

    async function saveLive(e: React.FormEvent) {
      e.preventDefault();
      setSaving(true);
      setSaved(false);
      setError(null);
      try {
        const res = await fetch("/api/finance/rules", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetId, config: buildLivePatch() }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || data === null) {
          setError(data?.error ?? "Request failed — your session may have expired; reload the page.");
          return;
        }
        setSaved(true);
      } catch {
        setError("Request failed — check your connection.");
      } finally {
        setSaving(false);
      }
    }

    return (
      <section className="max-w-2xl">
        <header className="mb-4">
          <div className="flex items-center gap-2">
            <h2 className="text-lg font-semibold text-ink-1">{targetLabel}</h2>
            <span className="rounded-full bg-inset px-2 py-0.5 text-xs font-medium text-ink-2">{targetId}</span>
          </div>
          <p className="mt-1 text-sm text-ink-3">{targetDescription}</p>
        </header>

        {error && <p className="mb-4 whitespace-pre-wrap rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

        <p className="mb-4 text-sm text-ink-3">
          Connect and post reports on the{" "}
          <a href="/finance/export" className="text-brand-link hover:underline">
            Export page
          </a>
          . This form only controls how {providerLabel} {recordNounPlural} get built.
        </p>

        <form onSubmit={saveLive} className="flex flex-col gap-5">
          <div className={GROUP_CLASS}>
            <h3 className="mb-3 text-sm font-semibold text-ink-1">{isXero ? "Contact" : "Vendor"}</h3>
            <div className="flex flex-col gap-4">
              <label className={LABEL_CLASS}>
                {isXero ? "Contact mode" : "Vendor mode"}
                <select className={INPUT_CLASS} value={payeeMode} onChange={(e) => update("payeeMode", e.target.value)}>
                  <option value="per-employee">A {payeeNoun} per employee (find-or-create)</option>
                  <option value="single">One shared {payeeNoun} for every report</option>
                </select>
              </label>
              {payeeMode === "single" && (
                <label className={LABEL_CLASS}>
                  {singleIdLabel}
                  <input
                    className={INPUT_CLASS}
                    type="text"
                    value={singleId}
                    onChange={(e) => update(singleIdKey, e.target.value)}
                  />
                  <span className="mt-1 block text-xs text-ink-3">{singleIdHelp}</span>
                </label>
              )}
            </div>
          </div>

          <div className={GROUP_CLASS}>
            <h3 className="mb-3 text-sm font-semibold text-ink-1">{isXero ? "Tax" : "Tax & accounts"}</h3>
            <div className="flex flex-col gap-4">
              <label className={LABEL_CLASS}>
                {taxLabel}
                <input
                  className={INPUT_CLASS}
                  type="text"
                  value={taxValue}
                  onChange={(e) => update(taxKey, e.target.value)}
                />
                <span className="mt-1 block text-xs text-ink-3">{taxHelp}</span>
              </label>
              {!isXero && (
                <label className={LABEL_CLASS}>
                  A/P account id
                  <input
                    className={INPUT_CLASS}
                    type="text"
                    value={apAccountId}
                    onChange={(e) => update("apAccountId", e.target.value)}
                  />
                  <span className="mt-1 block text-xs text-ink-3">
                    Optional Accounts Payable account the Bill posts to (defaults to QuickBooks&apos; own).
                  </span>
                </label>
              )}
            </div>
          </div>

          <div className={GROUP_CLASS}>
            <h3 className="mb-1 text-sm font-semibold text-ink-1">Account overrides</h3>
            <p className="mb-3 text-xs text-ink-3">{overrideHelp}</p>
            <div className="flex flex-col gap-2">
              {overridePairs.length === 0 && (
                <p className="text-xs text-ink-3">No overrides — every GL code auto-matches by account number or name.</p>
              )}
              {overridePairs.map((pair, i) => (
                <div key={i} className="flex items-center gap-2">
                  <input
                    className="w-1/2 rounded border border-line bg-card p-2 text-sm text-ink-1"
                    value={pair.glCode}
                    placeholder="GL code"
                    onChange={(e) => updateOverride(i, { glCode: e.target.value })}
                  />
                  <input
                    className="w-1/2 rounded border border-line bg-card p-2 text-sm text-ink-1"
                    value={pair.accountId}
                    placeholder={overrideValueLabel}
                    onChange={(e) => updateOverride(i, { accountId: e.target.value })}
                  />
                  <button
                    type="button"
                    aria-label="Remove override"
                    onClick={() => removeOverride(i)}
                    className="rounded border border-line px-2 py-1 text-xs text-red-700 hover:bg-red-50"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={addOverride}
              className="mt-3 rounded bg-inset px-3 py-1.5 text-xs font-medium text-ink-2 hover:opacity-90"
            >
              + Add override
            </button>
          </div>

          <div className="flex items-center gap-3">
            <button
              disabled={saving}
              className="rounded bg-brand px-4 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
            >
              {saving ? "Saving…" : "Save"}
            </button>
            {saved && <span className="text-sm text-status-success">Saved!</span>}
          </div>
        </form>
      </section>
    );
  }

  function update(key: string, value: unknown) {
    setConfig((prev) => ({ ...prev, [key]: value }));
    setSaved(false);
  }

  const columnsField = configSchema.find((f) => f.type === "columns");
  const scalarFields = configSchema.filter((f) => f.type !== "columns" && !RESERVED_KEYS.has(f.key));
  const reservedFields = configSchema.filter((f) => RESERVED_KEYS.has(f.key));

  function setColumns(next: Column[]) {
    update("columns", next);
  }
  function addColumn() {
    setColumns([...columns, { field: columnFieldOptions[0]?.value ?? "", header: "" }]);
  }
  function removeColumn(i: number) {
    setColumns(columns.filter((_, idx) => idx !== i));
  }
  function moveColumn(i: number, dir: -1 | 1) {
    const j = i + dir;
    if (j < 0 || j >= columns.length) return;
    const next = [...columns];
    [next[i], next[j]] = [next[j], next[i]];
    setColumns(next);
  }
  function updateColumn(i: number, patch: Partial<Column>) {
    setColumns(columns.map((c, idx) => (idx === i ? { ...c, ...patch } : c)));
  }

  function loadPreset() {
    if (!presetConfig) return;
    setConfig({ ...presetConfig });
    setSaved(false);
    setError(null);
  }

  function buildPatch(): Record<string, unknown> {
    const patch: Record<string, unknown> = {};
    for (const field of configSchema) {
      const value = config[field.key];
      switch (field.type) {
        case "columns":
          patch[field.key] = asColumns(value);
          break;
        case "toggle":
          patch[field.key] = Boolean(value);
          break;
        case "number":
          patch[field.key] = typeof value === "number" ? value : Number(value);
          break;
        case "select":
          if (value !== undefined && value !== null && value !== "") patch[field.key] = String(value);
          break;
        case "text":
        default: {
          // Blank text is omitted (never sent as "") — matches the long-standing Sage
          // semantics where an empty field means "leave the stored value untouched".
          const s = typeof value === "string" ? value.trim() : "";
          if (s !== "") patch[field.key] = s;
          break;
        }
      }
    }
    return patch;
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const res = await fetch("/api/finance/rules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetId, config: buildPatch() }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data === null) {
        setError(data?.error ?? "Request failed — your session may have expired; reload the page.");
        return;
      }
      setSaved(true);
    } catch {
      setError("Request failed — check your connection.");
    } finally {
      setSaving(false);
    }
  }

  function renderScalar(field: (typeof scalarFields)[number], disabled = false) {
    const value = config[field.key];
    const common = { disabled, className: INPUT_CLASS };
    switch (field.type) {
      case "select":
        return (
          <select {...common} value={value === undefined || value === null ? "" : String(value)} onChange={(e) => update(field.key, e.target.value)}>
            {(field.options ?? []).map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        );
      case "number":
        return (
          <input
            {...common}
            type="number"
            value={value === undefined || value === null ? "" : String(value)}
            onChange={(e) => update(field.key, e.target.value === "" ? "" : Number(e.target.value))}
          />
        );
      case "toggle":
        return (
          <label className="mt-1 flex items-center gap-2 text-sm text-ink-1">
            <input
              type="checkbox"
              disabled={disabled}
              checked={Boolean(value)}
              onChange={(e) => update(field.key, e.target.checked)}
            />
            Enabled
          </label>
        );
      case "text":
      default:
        return (
          <input
            {...common}
            type="text"
            value={typeof value === "string" ? value : ""}
            onChange={(e) => update(field.key, e.target.value)}
          />
        );
    }
  }

  const isGeneric = columnsField !== undefined;

  return (
    <section className="max-w-2xl">
      {/* Target header */}
      <header className="mb-4">
        <div className="flex items-center gap-2">
          <h2 className="text-lg font-semibold text-ink-1">{targetLabel}</h2>
          <span className="rounded-full bg-inset px-2 py-0.5 text-xs font-medium text-ink-2">{targetId}</span>
        </div>
        <p className="mt-1 text-sm text-ink-3">{targetDescription}</p>
      </header>

      {error && <p className="mb-4 whitespace-pre-wrap rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      <form onSubmit={save} className="flex flex-col gap-5">
        {/* Column mapper (generic-CSV targets only) */}
        {columnsField && (
          <div className={GROUP_CLASS}>
            <div className="mb-1 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-ink-1">{columnsField.label}</h3>
              {presetConfig && (
                <button
                  type="button"
                  onClick={loadPreset}
                  className="rounded bg-card px-2 py-1 text-xs font-medium text-ink-2 shadow-sm hover:bg-inset"
                >
                  Load {targetLabel} defaults
                </button>
              )}
            </div>
            {columnsField.help && <p className="mb-3 text-xs text-ink-3">{columnsField.help}</p>}
            <div className="flex flex-col gap-2">
              {columns.length === 0 && (
                <p className="text-xs text-ink-3">No columns yet — add one below.</p>
              )}
              {columns.map((col, i) => (
                <div key={i} className="flex items-center gap-2">
                  <span className="w-5 text-right text-xs text-ink-3">{i + 1}</span>
                  <select
                    className="w-1/2 rounded border border-line bg-card p-2 text-sm text-ink-1"
                    value={col.field}
                    onChange={(e) => updateColumn(i, { field: e.target.value })}
                  >
                    {columnFieldOptions.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <input
                    className="w-1/2 rounded border border-line bg-card p-2 text-sm text-ink-1"
                    value={col.header}
                    placeholder="Column header"
                    onChange={(e) => updateColumn(i, { header: e.target.value })}
                  />
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-label="Move up"
                      disabled={i === 0}
                      onClick={() => moveColumn(i, -1)}
                      className="rounded border border-line px-2 py-1 text-xs text-ink-2 hover:bg-inset disabled:opacity-30"
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label="Move down"
                      disabled={i === columns.length - 1}
                      onClick={() => moveColumn(i, 1)}
                      className="rounded border border-line px-2 py-1 text-xs text-ink-2 hover:bg-inset disabled:opacity-30"
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      aria-label="Remove column"
                      onClick={() => removeColumn(i)}
                      className="rounded border border-line px-2 py-1 text-xs text-red-700 hover:bg-red-50"
                    >
                      ✕
                    </button>
                  </div>
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={addColumn}
              className="mt-3 rounded bg-inset px-3 py-1.5 text-xs font-medium text-ink-2 hover:opacity-90"
            >
              + Add column
            </button>
          </div>
        )}

        {/* Scalar settings group (Sage's tax/bill fields, or a generic target's format controls) */}
        {scalarFields.length > 0 && (
          <div className={GROUP_CLASS}>
            <h3 className="mb-3 text-sm font-semibold text-ink-1">{isGeneric ? "Format" : "Bill numbering & tax details"}</h3>
            <div className="flex flex-col gap-4">
              {scalarFields.map((field) => (
                <label key={field.key} className={LABEL_CLASS}>
                  {field.label}
                  {renderScalar(field)}
                  {field.help && <span className="mt-1 block text-xs text-ink-3">{field.help}</span>}
                  {field.key === "billNoTemplate" && (
                    <span className="mt-1 block text-xs text-ink-3">
                      Example (today, first bill of the day):{" "}
                      <span className="font-mono">
                        {renderBillNoPreview(
                          (typeof config.billNoTemplate === "string" && config.billNoTemplate.trim()) ||
                            DEFAULT_BILL_NO_TEMPLATE_PLACEHOLDER
                        )}
                      </span>
                    </span>
                  )}
                </label>
              ))}
            </div>
          </div>
        )}

        {/* Reserved fields group (Sage LOCATION_ID/DEPT_ID — inert, shown disabled) */}
        {reservedFields.length > 0 && (
          <div className={`${GROUP_CLASS} opacity-80`}>
            <h3 className="mb-1 text-sm font-semibold text-ink-2">Reserved</h3>
            <p className="mb-3 text-xs text-ink-3">
              Not used today — these dimensions are always taken from the receipt, not from a default set here.
              Shown for reference.
            </p>
            <div className="flex flex-col gap-4">
              {reservedFields.map((field) => (
                <label key={field.key} className={LABEL_CLASS}>
                  {field.label}
                  {renderScalar(field, true)}
                  {field.help && <span className="mt-1 block text-xs text-ink-3">{field.help}</span>}
                </label>
              ))}
            </div>
          </div>
        )}

        <div className="flex items-center gap-3">
          <button
            disabled={saving}
            className="rounded bg-brand px-4 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
          >
            {saving ? "Saving…" : "Save"}
          </button>
          {saved && <span className="text-sm text-status-success">Saved!</span>}
        </div>
      </form>
    </section>
  );
}
