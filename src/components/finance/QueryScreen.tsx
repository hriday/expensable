"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatMoney } from "@/lib/format";
import { computePeriodRange, computeYtdRange, computeTrailingMonthsRange } from "@/lib/finance-chart";
import { JURISDICTION_NONE } from "@/lib/finance-query";

type Option = { id: string; name: string };
type TripOption = { id: string; label: string };
type PersonOption = { id: string; displayName: string };

type ReceiptRow = {
  id: string;
  purchaseDate: string | null;
  createdAt: string;
  merchant: string | null;
  merchantNormalized: string | null;
  total: string | number | null;
  homeAmount: string | number | null;
  reason: string | null;
  jurisdiction: string | null;
  owner: { id: string; displayName: string; department: { id: string; name: string } | null };
  category: { id: string; name: string } | null;
  trip: { id: string; label: string } | null;
  report: { id: string; name: string; status: string } | null;
  entity: { id: string; name: string; code: string };
  taxes: Array<{ amount: string | number; homeAmount: string | number | null; reclaimable: boolean }>;
};

type Filters = {
  personId: string;
  tripId: string;
  categoryId: string;
  jurisdiction: string;
  from: string;
  to: string;
  status: string;
  entityId: string;
  departmentId: string;
};

const EMPTY_FILTERS: Filters = {
  personId: "",
  tripId: "",
  categoryId: "",
  jurisdiction: "",
  from: "",
  to: "",
  status: "",
  entityId: "",
  departmentId: "",
};

const RESULT_LIMIT = 500;

type PresetKey = "last-month" | "last-3-months" | "ytd";

const PRESETS: { key: PresetKey; label: string }[] = [
  { key: "last-month", label: "Last month" },
  { key: "last-3-months", label: "Last 3 months" },
  { key: "ytd", label: "YTD" },
];

// Matches parseFinanceFilters' own default (server-side, per request) so the chip that's
// active on first render reflects the exact range the API would apply anyway if from/to
// were omitted entirely.
function presetRange(key: PresetKey): { from: string; to: string } {
  switch (key) {
    case "last-month":
      return computePeriodRange("last-month");
    case "last-3-months":
      return computeTrailingMonthsRange(3);
    case "ytd":
      return computeYtdRange();
  }
}

function cadAmount(r: ReceiptRow): number {
  const v = r.homeAmount ?? r.total;
  return v ? Number(v) : 0;
}

function taxCadAmount(r: ReceiptRow): number {
  return r.taxes.reduce((sum, t) => sum + Number(t.homeAmount ?? t.amount), 0);
}

// Only non-empty filter fields are sent — shared by the fetch and the Export CSV link so
// both hit /api/finance/{receipts,export} with the exact same query the user sees on screen.
function buildParams(filters: Filters): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    if (value) params.set(key, value);
  }
  return params;
}

export function QueryScreen({
  people,
  trips,
  categories,
  jurisdictions,
  entities,
  departments,
}: {
  people: PersonOption[];
  trips: TripOption[];
  categories: Option[];
  jurisdictions: string[];
  entities: Option[];
  departments: Option[];
}) {
  // Defaults to YTD (matching parseFinanceFilters' server-side default) so the visible
  // range and the active chip agree with what an omitted range would resolve to anyway.
  const [filters, setFilters] = useState<Filters>(() => ({ ...EMPTY_FILTERS, ...presetRange("ytd") }));
  const [activePreset, setActivePreset] = useState<PresetKey | null>("ytd");
  const [receipts, setReceipts] = useState<ReceiptRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Seq-guard against out-of-order responses, same pattern as FinanceDashboard/ReceiptList.
  const seqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async (f: Filters) => {
    const seq = ++seqRef.current;
    setLoading(true);
    try {
      const params = buildParams(f);
      const res = await fetch(`/api/finance/receipts?${params.toString()}`);
      const json = await res.json().catch(() => null);
      if (!mountedRef.current || seq !== seqRef.current) return;
      if (!res.ok || json === null) {
        setError(json?.error ?? "Failed to load receipts");
        return;
      }
      setError(null);
      setReceipts(json.receipts);
    } catch {
      if (!mountedRef.current || seq !== seqRef.current) return;
      setError("Failed to load receipts — check your connection");
    } finally {
      if (mountedRef.current && seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    refresh(filters);
  }, [filters, refresh]);

  function update<K extends keyof Filters>(key: K, value: string) {
    setFilters((f) => {
      const next = { ...f, [key]: value };
      // Mirrors parseFinanceFilters' one-sided defaulting (finance-query.ts) so the
      // displayed range always matches what the server actually applies once the request
      // goes out - clearing just one date field must not leave the screen showing an
      // open-ended range while the API silently bounds the other side.
      if (key === "to" && value === "" && next.from) {
        next.to = new Date().toISOString().slice(0, 10);
      } else if (key === "from" && value === "" && next.to) {
        next.from = `${next.to.slice(0, 4)}-01-01`;
      }
      return next;
    });
    // A manual date edit no longer matches any preset's computed range.
    if (key === "from" || key === "to") setActivePreset(null);
  }

  function selectPreset(key: PresetKey) {
    setActivePreset(key);
    setFilters((f) => ({ ...f, ...presetRange(key) }));
  }

  const chipClass = (active: boolean) =>
    `rounded px-3 py-1.5 text-sm font-medium ${
      active ? "bg-brand text-brand-foreground" : "border border-line bg-card text-ink-2 hover:bg-inset"
    }`;

  const exportHref = `/api/finance/export?${buildParams(filters).toString()}`;

  // Client-side sum over the loaded rows (capped at RESULT_LIMIT, same as the table itself) -
  // gives finance a filtered total ("what did the Montreal trip cost?") without a second
  // aggregation round-trip. The footer label calls out when the 500-row cap was hit so the
  // total isn't mistaken for the true filtered total of a larger match set (use Export CSV,
  // which is unbounded, for that).
  const totalCadAmount = receipts.reduce((sum, r) => sum + cadAmount(r), 0);
  const totalTaxCadAmount = receipts.reduce((sum, r) => sum + taxCadAmount(r), 0);

  return (
    <div>
      <div className="no-print mb-3 flex flex-wrap items-center gap-2">
        {PRESETS.map((p) => (
          <button
            key={p.key}
            type="button"
            onClick={() => selectPreset(p.key)}
            className={chipClass(activePreset === p.key)}
          >
            {p.label}
          </button>
        ))}
      </div>
      <div className="no-print mb-4 grid grid-cols-2 items-end gap-3 sm:grid-cols-3 lg:grid-cols-5">
        <label className="flex flex-col text-sm">
          <span className="mb-1 text-ink-3">Person</span>
          <select
            value={filters.personId}
            onChange={(e) => update("personId", e.target.value)}
            className="w-full min-w-0 truncate rounded border border-line bg-card p-2 text-sm text-ink-1"
          >
            <option value="">All</option>
            {people.map((p) => (
              <option key={p.id} value={p.id}>
                {p.displayName}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-sm">
          <span className="mb-1 text-ink-3">Trip</span>
          <select
            value={filters.tripId}
            onChange={(e) => update("tripId", e.target.value)}
            className="w-full min-w-0 truncate rounded border border-line bg-card p-2 text-sm text-ink-1"
          >
            <option value="">All</option>
            {trips.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-sm">
          <span className="mb-1 text-ink-3">Category</span>
          <select
            value={filters.categoryId}
            onChange={(e) => update("categoryId", e.target.value)}
            className="w-full min-w-0 truncate rounded border border-line bg-card p-2 text-sm text-ink-1"
          >
            <option value="">All</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-sm">
          <span className="mb-1 text-ink-3">Jurisdiction</span>
          <select
            value={filters.jurisdiction}
            onChange={(e) => update("jurisdiction", e.target.value)}
            className="w-full min-w-0 truncate rounded border border-line bg-card p-2 text-sm text-ink-1"
          >
            <option value="">All</option>
            {/* Null-jurisdiction receipts (failed scans, manual entries) appear under "All"
                but would match no specific jurisdiction — this option lets finance list
                exactly those, so the specific filters always sum back to "All". */}
            <option value={JURISDICTION_NONE}>— none —</option>
            {jurisdictions.map((j) => (
              <option key={j} value={j}>
                {j}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-sm">
          <span className="mb-1 text-ink-3">Entity</span>
          <select
            value={filters.entityId}
            onChange={(e) => update("entityId", e.target.value)}
            className="w-full min-w-0 truncate rounded border border-line bg-card p-2 text-sm text-ink-1"
          >
            <option value="">All</option>
            {entities.map((e) => (
              <option key={e.id} value={e.id}>
                {e.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-sm">
          <span className="mb-1 text-ink-3">Department</span>
          <select
            value={filters.departmentId}
            onChange={(e) => update("departmentId", e.target.value)}
            className="w-full min-w-0 truncate rounded border border-line bg-card p-2 text-sm text-ink-1"
          >
            <option value="">All</option>
            {departments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col text-sm">
          <span className="mb-1 text-ink-3">Status</span>
          <select
            value={filters.status}
            onChange={(e) => update("status", e.target.value)}
            className="w-full min-w-0 truncate rounded border border-line bg-card p-2 text-sm text-ink-1"
          >
            <option value="">All</option>
            <option value="SUBMITTED">Submitted</option>
            <option value="APPROVED">Approved</option>
          </select>
        </label>
        <label className="flex flex-col text-sm">
          <span className="mb-1 text-ink-3">From</span>
          <input
            type="date"
            value={filters.from}
            onChange={(e) => update("from", e.target.value)}
            className="w-full min-w-0 truncate rounded border border-line bg-card p-2 text-sm text-ink-1"
          />
        </label>
        <label className="flex flex-col text-sm">
          <span className="mb-1 text-ink-3">To</span>
          <input
            type="date"
            value={filters.to}
            onChange={(e) => update("to", e.target.value)}
            className="w-full min-w-0 truncate rounded border border-line bg-card p-2 text-sm text-ink-1"
          />
        </label>
        <a
          href={exportHref}
          className="self-end justify-self-start rounded bg-brand px-3 py-2 text-sm font-medium text-brand-foreground hover:opacity-90"
        >
          Export CSV
        </a>
      </div>

      {error && <p className="mb-4 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      {!loading && receipts.length === 0 ? (
        <p className="rounded-xl bg-card p-6 text-sm text-ink-3 shadow-sm">No receipts match these filters.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl bg-card shadow-sm">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr className="border-b border-line text-left text-ink-3">
                <th className="p-3">Date</th>
                <th className="p-3">Owner</th>
                <th className="p-3">Merchant</th>
                <th className="p-3">Category</th>
                <th className="p-3">Trip</th>
                <th className="p-3">Reason</th>
                <th className="p-3">Jurisdiction</th>
                <th className="p-3 text-right">CAD Amount</th>
                <th className="p-3 text-right">Tax</th>
                <th className="p-3">Report</th>
                <th className="p-3">Entity</th>
                <th className="p-3">Department</th>
              </tr>
            </thead>
            <tbody>
              {receipts.map((r) => {
                const date = (r.purchaseDate ?? r.createdAt).slice(0, 10);
                return (
                  <tr key={r.id} className="border-b border-line">
                    <td className="p-3">
                      <Link href={`/receipts/${r.id}`} className="text-brand-link hover:underline">
                        {date}
                      </Link>
                    </td>
                    <td className="p-3">
                      <Link href={`/finance/people/${r.owner.id}`} className="text-brand-link hover:underline">
                        {r.owner.displayName}
                      </Link>
                    </td>
                    <td className="p-3">{r.merchantNormalized ?? r.merchant ?? "Unknown"}</td>
                    <td className="p-3">{r.category?.name ?? "Uncategorized"}</td>
                    <td className="p-3">{r.trip?.label ?? ""}</td>
                    <td className="p-3">{r.reason ?? ""}</td>
                    <td className="p-3">{r.jurisdiction ?? "—"}</td>
                    <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                      {formatMoney(cadAmount(r), "CAD")}
                    </td>
                    <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                      {formatMoney(taxCadAmount(r), "CAD")}
                    </td>
                    <td className="p-3">
                      {r.report ? (
                        <Link href={`/reports/${r.report.id}`} className="text-brand-link hover:underline">
                          {r.report.name}
                        </Link>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="p-3">{r.entity.name}</td>
                    <td className="p-3">{r.owner.department?.name ?? ""}</td>
                  </tr>
                );
              })}
            </tbody>
            <tfoot>
              <tr className="border-t border-line font-medium">
                <td className="p-3" colSpan={7}>
                  {receipts.length === RESULT_LIMIT ? `Total (${RESULT_LIMIT} shown)` : "Total"}
                </td>
                <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {formatMoney(totalCadAmount, "CAD")}
                </td>
                <td className="p-3 text-right" style={{ fontVariantNumeric: "tabular-nums" }}>
                  {formatMoney(totalTaxCadAmount, "CAD")}
                </td>
                <td className="p-3" colSpan={3} />
              </tr>
            </tfoot>
          </table>
          {receipts.length === RESULT_LIMIT && (
            <p className="p-3 text-xs text-ink-3">
              Showing the first {RESULT_LIMIT} matching receipts — narrow the filters to see more precisely.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
