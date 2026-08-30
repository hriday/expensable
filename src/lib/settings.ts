import { AppSetting, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { EXPORT_TARGET_IDS, ExportTargetId, DEFAULT_EXPORT_TARGET } from "@/lib/export/targets";

// Re-exported for backward compatibility: every existing importer of these from
// "@/lib/settings" (adapters aside — see src/lib/export/targets.ts's own comment) keeps
// working unchanged. EXPORT_TARGET_IDS/ExportTargetId/DEFAULT_EXPORT_TARGET now live in
// targets.ts, which is db-free (no @/lib/db import) — this module still imports Prisma/db
// for everything else it does, so adapter modules that need only the target-id shape should
// import it from "@/lib/export/targets" directly rather than through here.
export { EXPORT_TARGET_IDS, DEFAULT_EXPORT_TARGET };
export type { ExportTargetId };

// Allow-listed AppSetting keys. Anything not in this list is rejected by
// setSetting — AppSetting is a free-form key/value store and we don't want
// arbitrary keys written through the admin settings surface.
export const SETTINGS_KEYS = [
  "qcRegistered",
  "brandPrimary",
  "brandPrimaryForeground",
  "brandAccent",
  "brandSurface",
  // Plan 12 (configurable approval rules) — both OFF when null. Stored as a validated
  // decimal/integer string when set; the API/UI clear a rule by writing "" (see
  // CLEARABLE_KEYS below), never by deleting the row.
  "autoApproveThresholdCad",
  "escalationDays",
  // Plan 14 (dual approval) — OFF when null, same string/clear-sentinel convention as the
  // two keys above. See the cross-key guard in setSetting: when both this and
  // autoApproveThresholdCad are set, dual must be strictly greater than auto.
  "dualApproveThresholdCad",
  // homeCurrency: the org's reporting currency, seeded directly via prisma/seed.ts today
  // (appSetting.upsert) and now also reachable through setSetting/the admin settings route.
  // A plain 3-letter ISO-4217 code (e.g. "USD") - no CLEARABLE_KEYS entry, since there's no
  // "explicitly OFF" state to represent (same convention as the Sage tax-detail keys above).
  "homeCurrency",
  // Spec E Task 3 (de-Sage-ify export settings): replaces the five Sage-named keys that used
  // to live here (sageLocationId/sageDeptId/sageTaxDetailTaxable/sageTaxDetailExempt/
  // sageBillNoTemplate) with a target-neutral pair so this module doesn't need a new key per
  // accounting system. activeExportTarget picks which adapter is live (validated against
  // EXPORT_TARGET_IDS below); exportConfig is a JSON-string blob keyed by target id, e.g.
  // {"sage-intacct": {billNoTemplate, taxDetailTaxable, taxDetailExempt, locationId, deptId}}.
  // This module only validates the OUTER shape (parses as JSON, is an object, top-level keys
  // are known target ids) - deep per-field validation of a given target's config (the old
  // bill-no-template token/charset/length rules, the tax-detail non-empty rule, etc.) is
  // deferred to that target's adapter (Task 5/6), not re-implemented here. See
  // getActiveTarget/getExportConfig below and the settings_export_config data migration that
  // folds forward any pre-existing sage* rows.
  "activeExportTarget",
  "exportConfig",
] as const;
export type SettingKey = (typeof SETTINGS_KEYS)[number];
export type Settings = Record<SettingKey, string | null>;

// Accepts an optional Prisma client so callers running inside a db.$transaction (e.g.
// submitReport's auto-approve check) can pass `tx` and read the setting within the same
// transaction instead of opening a separate connection — same pattern as
// resolveApprovers/canDecide in approvals.ts.
type Client = Prisma.TransactionClient | typeof db;

// Brand color keys are also validated as #rrggbb hex at the API layer (zod) before this is
// called — this is defense-in-depth so any future writer of setSetting (a script, a new
// route) can't slip a non-hex value into a CSS custom property.
const BRAND_COLOR_KEYS = new Set<SettingKey>(["brandPrimary", "brandPrimaryForeground", "brandAccent", "brandSurface"]);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

// Plan 12 rule-value validation, same defense-in-depth precedent as brand colors above.
// Empty string is deliberately exempt from these regexes — see CLEARABLE_KEYS.
const AUTO_APPROVE_THRESHOLD_RE = /^\d+(\.\d{1,2})?$/;
// H2 fix round: setSetting is the LAST line of defense on this value — the dedicated
// /api/finance/rules route no longer accepts this key at all (FINANCE can no longer touch
// it), but this hard ceiling is defense-in-depth against any other future writer (a script,
// a bug in the ADMIN-only route) setting an absurdly high threshold that would auto-approve
// every report in the company with no human review. $5,000 CAD is well above any plausible
// single-report auto-approve policy for this company (its own configured value at the time
// of writing is $50) while still being far below "effectively unlimited" — picked as a round,
// generous-but-bounded number, not derived from any specific report data.
export const MAX_AUTO_APPROVE_CAD = 5000;
const ESCALATION_DAYS_RE = /^\d+$/;
// Plan 14 (dual approval) — same shape/validation as autoApproveThresholdCad.
const DUAL_APPROVE_THRESHOLD_RE = /^\d+(\.\d{1,2})?$/;

// homeCurrency: 3-letter uppercase ISO-4217 code (e.g. "USD"), same defense-in-depth
// precedent as every other key above.
const CURRENCY_RE = /^[A-Z]{3}$/;

// Settings whose OFF representation is an explicit empty-string write (the admin settings
// API has no way to delete a row, only upsert a string) rather than the row being absent.
// getSettings() below normalizes "" back to null for these keys so every other consumer
// (submitReport, canDecide, the rules page) only ever sees "a valid value or null" and
// never has to special-case "". Chosen over the alternative (route deletes the row on
// clear) because setSetting's signature is upsert-only and this keeps that unchanged.
const CLEARABLE_KEYS = new Set<SettingKey>(["autoApproveThresholdCad", "escalationDays", "dualApproveThresholdCad"]);

export async function getSettings(client: Client = db): Promise<Settings> {
  const rows = await client.appSetting.findMany({ where: { key: { in: [...SETTINGS_KEYS] } } });
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const settings = {} as Settings;
  for (const key of SETTINGS_KEYS) {
    const raw = byKey.get(key) ?? null;
    settings[key] = raw === "" && CLEARABLE_KEYS.has(key) ? null : raw;
  }
  return settings;
}

// Tx-aware variant of setSetting — same validation (including the cross-key dual>auto guard,
// which reads getSettings(tx) so it sees writes made earlier in the same transaction) plus a
// single tx.appSetting.upsert + tx.auditLog.create, but no nested transaction of its own. Added
// for importConfig (config-io.ts), which upserts a whole config bundle — entities, departments,
// categories, and settings — inside ONE db.$transaction; setSetting can't be called from inside
// another transaction because it opens its own. setSetting below now just opens a transaction
// and delegates to this.
export async function setSettingTx(tx: Client, actorId: string, key: string, value: string): Promise<AppSetting> {
  if (!SETTINGS_KEYS.includes(key as SettingKey)) throw new Error(`unknown setting key: ${key}`);
  if (BRAND_COLOR_KEYS.has(key as SettingKey) && !HEX_COLOR_RE.test(value)) {
    throw new Error(`invalid value for ${key}: must be a #rrggbb hex color`);
  }
  if (key === "homeCurrency" && !CURRENCY_RE.test(value)) {
    throw new Error("invalid value for homeCurrency: must be a 3-letter ISO-4217 code (e.g. USD)");
  }
  if (key === "activeExportTarget" && !(EXPORT_TARGET_IDS as readonly string[]).includes(value)) {
    throw new Error(`invalid value for activeExportTarget: must be one of ${EXPORT_TARGET_IDS.join(", ")}`);
  }
  // exportConfig: outer-shape validation only (parses as JSON, is a plain object, every
  // top-level key is a known export target id) - see the SETTINGS_KEYS comment above for why
  // deep per-target field validation is deliberately NOT done here.
  if (key === "exportConfig") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error("invalid value for exportConfig: must be valid JSON");
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("invalid value for exportConfig: must be a JSON object");
    }
    const unknownTargets = Object.keys(parsed).filter((k) => !(EXPORT_TARGET_IDS as readonly string[]).includes(k));
    if (unknownTargets.length > 0) {
      throw new Error(`invalid value for exportConfig: unknown export target id(s): ${unknownTargets.join(", ")}`);
    }
  }
  // "" is the clear/OFF sentinel for these two keys (see CLEARABLE_KEYS) — skip the
  // format check for it, but every non-empty value must be a valid positive number.
  if (key === "autoApproveThresholdCad" && value !== "") {
    if (!AUTO_APPROVE_THRESHOLD_RE.test(value) || Number(value) <= 0) {
      throw new Error(`invalid value for ${key}: must be a positive decimal amount (up to 2 decimal places)`);
    }
    if (Number(value) > MAX_AUTO_APPROVE_CAD) {
      throw new Error(`invalid value for ${key}: must not exceed the $${MAX_AUTO_APPROVE_CAD} CAD ceiling`);
    }
  }
  if (key === "escalationDays" && value !== "") {
    if (!ESCALATION_DAYS_RE.test(value) || Number(value) <= 0) {
      throw new Error(`invalid value for ${key}: must be a positive whole number of days`);
    }
  }
  if (key === "dualApproveThresholdCad" && value !== "") {
    if (!DUAL_APPROVE_THRESHOLD_RE.test(value) || Number(value) <= 0) {
      throw new Error(`invalid value for ${key}: must be a positive decimal amount (up to 2 decimal places)`);
    }
  }
  // Cross-key guard (Plan 14): when BOTH autoApproveThresholdCad and dualApproveThresholdCad
  // would end up set (using the value this call is about to write for whichever one of the
  // two keys it targets, and the current stored value for the other), dualApproveThresholdCad
  // must be STRICTLY greater than autoApproveThresholdCad — otherwise a report's total could
  // simultaneously qualify for instant auto-approval AND require two-stage approval, which is
  // nonsensical. Checked on every write to either key, so the pair can never end up invalid
  // regardless of which one is written first or second. Not itself transactional against a
  // concurrent write to the other key — same accepted precedent as the rest of this
  // defense-in-depth validation (admin-only, low-frequency, low-stakes settings writes).
  if (key === "autoApproveThresholdCad" || key === "dualApproveThresholdCad") {
    const current = await getSettings(tx);
    const effectiveAuto = key === "autoApproveThresholdCad" ? value : current.autoApproveThresholdCad;
    const effectiveDual = key === "dualApproveThresholdCad" ? value : current.dualApproveThresholdCad;
    const autoNum = effectiveAuto && effectiveAuto !== "" ? Number(effectiveAuto) : null;
    const dualNum = effectiveDual && effectiveDual !== "" ? Number(effectiveDual) : null;
    if (autoNum !== null && dualNum !== null && !(dualNum > autoNum)) {
      throw new Error(
        "invalid threshold: dualApproveThresholdCad must be strictly greater than autoApproveThresholdCad"
      );
    }
  }
  // Record the previous value alongside the new one - for money-policy keys
  // (auto-approve threshold, escalation days) a single audit row should tell the
  // whole story without reconstructing history from row ordering.
  const previous = (await tx.appSetting.findUnique({ where: { key } }))?.value ?? null;
  const setting = await tx.appSetting.upsert({ where: { key }, update: { value }, create: { key, value } });
  await tx.auditLog.create({
    data: { actorId, action: "settings.update", targetType: "AppSetting", targetId: key, detail: { previous, value } },
  });
  return setting;
}

// setSetting opens its own transaction and delegates to setSettingTx — every existing caller
// (the admin settings route, finance rules route, tests) keeps working unchanged; only a
// caller already inside its own db.$transaction (importConfig) needs setSettingTx directly.
export async function setSetting(actorId: string, key: string, value: string): Promise<AppSetting> {
  return db.$transaction((tx) => setSettingTx(tx, actorId, key, value));
}

// getActiveTarget/getExportConfig (Spec E Task 3): the read-side pair for
// activeExportTarget/exportConfig. Both are deliberately permissive on malformed/missing
// input (default instead of throw) — unlike setSettingTx's validation above, a READ must
// never fail the page/export it's called from just because some earlier write left the row
// unset or (in principle, since this module only shape-validates on write) subtly odd.
export function getActiveTarget(settings: Settings): ExportTargetId {
  const value = settings.activeExportTarget;
  return value !== null && (EXPORT_TARGET_IDS as readonly string[]).includes(value)
    ? (value as ExportTargetId)
    : DEFAULT_EXPORT_TARGET;
}

export function getExportConfig(settings: Settings): Record<string, unknown> {
  if (!settings.exportConfig) return {};
  try {
    const parsed: unknown = JSON.parse(settings.exportConfig);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through to the {} default below
  }
  return {};
}

// getExportConfigField: convenience read of a single string field out of one target's slice
// of exportConfig (e.g. getExportConfigField(settings, "sage-intacct", "billNoTemplate")) -
// used by src/lib/sage.ts and the two admin/finance pages that still surface the Sage export
// settings form (Task 3 stopgap; rebuilt properly once the adapter registry lands). Returns
// null for a missing target, a missing field, or a non-string field value.
export function getExportConfigField(settings: Settings, targetId: ExportTargetId, field: string): string | null {
  const target = getExportConfig(settings)[targetId];
  if (target === null || typeof target !== "object" || Array.isArray(target)) return null;
  const value = (target as Record<string, unknown>)[field];
  return typeof value === "string" ? value : null;
}

// The org's reporting currency for accounting exports — uppercased, defaulting to CAD when
// unset so a CAD (or never-configured) org is byte-for-byte unchanged. The single source of
// truth every export path (live connectors + Sage CSV) reads instead of a hardcoded "CAD".
export function homeCurrencyOf(settings: Pick<Settings, "homeCurrency">): string {
  return (settings.homeCurrency ?? "").toUpperCase() || "CAD";
}

// mergeExportConfigTarget: builds the JSON string to write back to the exportConfig setting
// after patching a single target's fields, preserving every other target untouched. Used by
// the finance rules route (per-target config object, adapter-validated) and the admin settings
// route's Sage stopgap. `patch` is Record<string, unknown> — a Sage patch is all strings, but a
// generic-CSV config also carries arrays (columns), numbers (decimalPlaces) and booleans
// (includeHeader), so the value type must not be narrowed to string.
export function mergeExportConfigTarget(
  settings: Settings,
  targetId: ExportTargetId,
  patch: Record<string, unknown>
): string {
  const current = getExportConfig(settings);
  const currentTarget = current[targetId];
  const mergedTarget = {
    ...(currentTarget !== null && typeof currentTarget === "object" && !Array.isArray(currentTarget) ? currentTarget : {}),
    ...patch,
  };
  return JSON.stringify({ ...current, [targetId]: mergedTarget });
}
