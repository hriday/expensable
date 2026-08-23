"use client";

import { useState } from "react";

type RulesProps = {
  initialAutoApproveThresholdCad: string | null;
  initialEscalationDays: string | null;
  initialDualApproveThresholdCad: string | null;
};

// H2 fix (Plan 23 batch 5): these three keys directly gate approval/payment — they were
// previously savable by FINANCE through /api/finance/rules, which let a FINANCE user turn
// off human review for their own reports (auto-approve threshold set sky-high) and then
// export+pay themselves through FINANCE-held endpoints. They are now ADMIN-only, saved
// through /api/admin/settings (unchanged endpoint, already accepted these keys) — this
// component moved from the Finance → Rules page to Admin → Settings accordingly. One key per
// request so a bad value in one rule never blocks the others.
async function saveRule(
  key: "autoApproveThresholdCad" | "escalationDays" | "dualApproveThresholdCad",
  value: string
): Promise<string | null> {
  const res = await fetch("/api/admin/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ [key]: value }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || data === null) {
    return data?.error ?? "Request failed — your session may have expired; reload the page.";
  }
  return null;
}

export function ApprovalRules({
  initialAutoApproveThresholdCad,
  initialEscalationDays,
  initialDualApproveThresholdCad,
}: RulesProps) {
  return (
    <div className="flex max-w-2xl flex-col gap-6">
      <RuleCard
        ruleKey="autoApproveThresholdCad"
        title="Auto-approve small reports"
        fieldLabel="Threshold (CAD)"
        placeholder="e.g. 50.00"
        inputMode="decimal"
        initialValue={initialAutoApproveThresholdCad}
        statusLabel={(applied) => `ON — $${applied} or less`}
        describe={(applied) =>
          applied !== null
            ? `What this means: a submitted report totaling $${applied} CAD or less is approved the instant it's submitted — no manager review. It's audited with "Automatic (policy)" as the approver, and the submitter is notified right away instead of the approver. A report over $${applied} still goes to the resolved approver exactly as before.`
            : 'What turning this on means: a submitted report at or under the amount you set is approved instantly at submit time, with no manager review — audited as "Automatic (policy)", the submitter notified immediately. Reports over the amount are unaffected.'
        }
      />
      <RuleCard
        ruleKey="escalationDays"
        title="Escalate reports waiting too long"
        fieldLabel="Days waiting"
        placeholder="e.g. 5"
        inputMode="numeric"
        initialValue={initialEscalationDays}
        statusLabel={(applied) => `ON — after ${applied} day${applied === "1" ? "" : "s"}`}
        describe={(applied) =>
          applied !== null
            ? `What this means: once a submitted report has been waiting ${applied} day${applied === "1" ? "" : "s"} or more without a decision, any Finance user — not just the assigned manager — can decide it. It shows up in Finance's approvals queue marked "waiting Nd". The manager keeps the ability to decide it too; this only adds a second path and never removes the manager's.`
            : "What turning this on means: a submitted report that has waited this many days without a decision becomes decidable by any Finance user, not just the assigned manager, and appears in Finance's approvals queue marked with how long it's been waiting. The manager can still decide it first — this adds a second path, it doesn't take anything away."
        }
      />
      {/* Plan 14 Task 2: two people, two distinct hops (manager, then the manager's manager — or
          Finance when there's no grand-manager) must approve a report over this amount before it's
          finalized. The server's cross-key guard (setSetting in src/lib/settings.ts) rejects a
          dual threshold that isn't strictly greater than the auto-approve threshold above — that
          error surfaces here verbatim, same as every other rule error on this page. */}
      <RuleCard
        ruleKey="dualApproveThresholdCad"
        title="Dual approval for large reports"
        fieldLabel="Threshold (CAD)"
        placeholder="e.g. 500.00"
        inputMode="decimal"
        initialValue={initialDualApproveThresholdCad}
        statusLabel={(applied) => `ON — over $${applied}`}
        describe={(applied) =>
          applied !== null
            ? `What this means: a submitted report totaling more than $${applied} CAD needs two separate approvals before it's finalized — first the manager, then the manager's manager (or a Finance user, when there's no manager's manager). The same person can never give both approvals. It stays visible and decidable to the manager while awaiting the second approval, is fully audited at each step, and both approvers are emailed at their turn. A report at or under $${applied} needs only one approval, exactly as before.`
            : "What turning this on means: a submitted report over the amount you set needs a second, independent approval — from the manager's own manager, or a Finance user when there isn't one — before it's finalized. The same person can never approve it twice. Reports at or under the amount are unaffected."
        }
      />
    </div>
  );
}

function RuleCard({
  ruleKey,
  title,
  fieldLabel,
  placeholder,
  inputMode,
  initialValue,
  statusLabel,
  describe,
}: {
  ruleKey: "autoApproveThresholdCad" | "escalationDays" | "dualApproveThresholdCad";
  title: string;
  fieldLabel: string;
  placeholder: string;
  inputMode: "decimal" | "numeric";
  initialValue: string | null;
  statusLabel: (applied: string) => string;
  describe: (applied: string | null) => string;
}) {
  const [applied, setApplied] = useState(initialValue);
  const [value, setValue] = useState(initialValue ?? "");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = value.trim();
    setSaving(true);
    setSaved(false);
    setError(null);
    const err = await saveRule(ruleKey, trimmed);
    setSaving(false);
    if (err) return setError(err);
    setApplied(trimmed === "" ? null : trimmed);
    setSaved(true);
  }

  async function handleTurnOff() {
    setSaving(true);
    setSaved(false);
    setError(null);
    const err = await saveRule(ruleKey, "");
    setSaving(false);
    if (err) return setError(err);
    setValue("");
    setApplied(null);
    setSaved(true);
  }

  return (
    <section className="rounded-xl bg-card p-4 shadow-sm">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-medium text-ink-1">{title}</h2>
        <span className={`text-sm font-medium ${applied !== null ? "text-status-success" : "text-ink-3"}`}>
          {applied !== null ? statusLabel(applied) : "OFF"}
        </span>
      </div>

      <p className="mt-2 text-sm text-ink-3">{describe(applied)}</p>

      {error && <p className="mt-3 rounded bg-red-50 p-2 text-sm text-red-700">{error}</p>}

      <form onSubmit={handleSave} className="mt-3 flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-sm">
          {fieldLabel}
          <input
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setSaved(false);
            }}
            placeholder={placeholder}
            inputMode={inputMode}
            className="w-40 rounded border border-line bg-card p-2 text-sm text-ink-1"
          />
        </label>
        <button
          type="submit"
          disabled={saving || value.trim() === ""}
          className="rounded bg-brand px-3 py-2 text-sm font-medium text-brand-foreground hover:opacity-90 disabled:opacity-50"
        >
          {saving ? "Saving…" : "Save"}
        </button>
        {applied !== null && (
          <button
            type="button"
            disabled={saving}
            onClick={handleTurnOff}
            className="rounded border border-line px-3 py-2 text-sm font-medium text-ink-2 hover:bg-card disabled:opacity-50"
          >
            Turn off
          </button>
        )}
        {saved && <span className="text-sm text-status-success">Saved!</span>}
      </form>
    </section>
  );
}
