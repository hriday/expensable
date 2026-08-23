"use client";

import { useState } from "react";
import { computePeriodRange, type PeriodPreset } from "@/lib/finance-chart";
import { MAX_RANGE_DAYS, rangeSpanDays, rangeTooLargeMessage } from "@/lib/finance-query";

const PRESETS: { key: PeriodPreset; label: string }[] = [
  { key: "this-month", label: "This month" },
  { key: "last-month", label: "Last month" },
  { key: "this-quarter", label: "This quarter" },
  { key: "this-year", label: "This year" },
];

// Pure so it's unit-testable without rendering the component. YYYY-MM-DD strings sort
// lexicographically the same as chronologically, so a plain string comparison is exact.
export function isValidCustomRange(from: string, to: string): boolean {
  return from <= to;
}

// Mirrors the server's clamp (parseFinanceFilters, MAX_RANGE_DAYS) so an over-wide custom
// range is rejected here, before the request round-trip, with the exact same limit and
// error text the API would otherwise 400 with.
export function isWithinMaxRange(from: string, to: string): boolean {
  return rangeSpanDays(from, to) <= MAX_RANGE_DAYS;
}

// Filter row above the charts (dataviz interaction rule: date range first, presets before
// custom). Uncontrolled — the parent gets an {from, to} range via onChange and re-fetches;
// this component owns only which preset/custom values are currently selected.
export function PeriodPicker({ onChange }: { onChange: (range: { from: string; to: string }) => void }) {
  const [selected, setSelected] = useState<PeriodPreset | "custom">("this-month");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [customError, setCustomError] = useState<string | null>(null);

  function selectPreset(preset: PeriodPreset) {
    setSelected(preset);
    setCustomError(null);
    onChange(computePeriodRange(preset));
  }

  function applyCustom() {
    if (!customFrom || !customTo) return;
    if (!isValidCustomRange(customFrom, customTo)) {
      setCustomError("Start date must be before end date");
      return;
    }
    if (!isWithinMaxRange(customFrom, customTo)) {
      setCustomError(rangeTooLargeMessage(rangeSpanDays(customFrom, customTo)));
      return;
    }
    setCustomError(null);
    setSelected("custom");
    onChange({ from: customFrom, to: customTo });
  }

  const buttonClass = (active: boolean) =>
    `rounded px-3 py-1.5 text-sm font-medium ${
      active ? "bg-brand text-brand-foreground" : "border border-line bg-card text-ink-2 hover:bg-inset"
    }`;

  return (
    <div className="flex flex-wrap items-center gap-2">
      {PRESETS.map((p) => (
        <button key={p.key} type="button" onClick={() => selectPreset(p.key)} className={buttonClass(selected === p.key)}>
          {p.label}
        </button>
      ))}
      <span className="mx-1 h-5 w-px bg-line" aria-hidden="true" />
      <label className="sr-only" htmlFor="finance-range-from">
        Custom range start
      </label>
      <input
        id="finance-range-from"
        type="date"
        value={customFrom}
        onChange={(e) => {
          setCustomFrom(e.target.value);
          setCustomError(null);
        }}
        className="rounded border border-line bg-card p-1.5 text-sm text-ink-1"
      />
      <span className="text-sm text-ink-3">to</span>
      <label className="sr-only" htmlFor="finance-range-to">
        Custom range end
      </label>
      <input
        id="finance-range-to"
        type="date"
        value={customTo}
        onChange={(e) => {
          setCustomTo(e.target.value);
          setCustomError(null);
        }}
        className="rounded border border-line bg-card p-1.5 text-sm text-ink-1"
      />
      <button type="button" onClick={applyCustom} className={buttonClass(selected === "custom")}>
        Apply
      </button>
      {customError && <span className="text-sm text-status-danger">{customError}</span>}
    </div>
  );
}
