// Headline-number tile for the finance dashboard. Label is small caps, value is large and
// tabular so a row of tiles aligns (Global Constraints "Chart rules": stat tiles).
export function StatTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="chart-card rounded-xl bg-card p-4 shadow-sm">
      <p className="text-xs font-medium uppercase tracking-wide text-ink-3" style={{ fontVariant: "small-caps" }}>
        {label}
      </p>
      <p className="mt-1 text-2xl font-semibold text-ink-1" style={{ fontVariantNumeric: "tabular-nums" }}>
        {value}
      </p>
    </div>
  );
}
