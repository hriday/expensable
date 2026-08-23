import { AppSetting, Prisma } from "@prisma/client";
import { db } from "@/lib/db";

// Allow-listed AppSetting keys. Anything not in this list is rejected by
// setSetting — AppSetting is a free-form key/value store and we don't want
// arbitrary keys written through the admin settings surface.
export const SETTINGS_KEYS = [
  "qcRegistered",
  "sageLocationId",
  "sageDeptId",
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
  // Plan 18 (Sage export tax columns) — Sage Intacct TAX_DETAILID names, plain non-empty
  // trimmed strings (like the brand colors below), NOT a CLEARABLE_KEYS sentinel: unset
  // simply means "unset" (null), there's no separate OFF state to represent. Export-time
  // resolution/defaulting/the taxable-required-when-taxed rule lives in src/lib/sage.ts, not
  // here - this module only stores and format-validates the two strings.
  "sageTaxDetailTaxable",
  "sageTaxDetailExempt",
  // Plan 20 (user: "in the sage export, the bill number needs to be changed"; revised
  // mid-flight to be finance-customizable): the Sage BILL_NO template, containing
  // {YYYYMMDD}/{SEQ} tokens. Same non-empty/non-clearable convention as the two tax-detail
  // keys above - settings.ts only shape-validates it (token/charset/length); the DEFAULT
  // value and the actual per-export rendering live in src/lib/sage.ts, matching where
  // DEFAULT_EXEMPT_TAX_DETAIL lives for the same reason (export-time resolution is that
  // module's job, not this one's).
  "sageBillNoTemplate",
  // homeCurrency: the org's reporting currency, seeded directly via prisma/seed.ts today
  // (appSetting.upsert) and now also reachable through setSetting/the admin settings route.
  // A plain 3-letter ISO-4217 code (e.g. "USD") - no CLEARABLE_KEYS entry, since there's no
  // "explicitly OFF" state to represent (same convention as the Sage tax-detail keys above).
  "homeCurrency",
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

// Plan 18: Sage TAX_DETAILID names — plain non-empty strings (free text, unlike the hex
// colors/numeric thresholds above; a Sage tax detail name has no fixed format to regex
// against), validated the same defense-in-depth way as every other key here. NOT in
// CLEARABLE_KEYS — these two never accept "" as a value at all (there's no "explicitly OFF"
// state to represent; the row is simply absent when unset).
const SAGE_TAX_DETAIL_KEYS = new Set<SettingKey>(["sageTaxDetailTaxable", "sageTaxDetailExempt"]);

// Plan 20: sageBillNoTemplate validation. Every error message below deliberately contains the
// literal lowercase word "template" (not just relying on the key name's capitalized
// "...Template" substring) so callers can match /template/ uniformly, per the plan.
const BILL_NO_TEMPLATE_TOKEN_RE = /\{[^}]*\}/g;
const KNOWN_BILL_NO_TEMPLATE_TOKENS = new Set(["{YYYYMMDD}", "{SEQ}"]);
// Allowed literal characters OUTSIDE the {YYYYMMDD}/{SEQ} tokens themselves.
const BILL_NO_TEMPLATE_LITERAL_RE = /^[A-Za-z0-9._/\- ]*$/;
const MAX_BILL_NO_TEMPLATE_RENDERED_LENGTH = 40;

// homeCurrency: 3-letter uppercase ISO-4217 code (e.g. "USD"), same defense-in-depth
// precedent as every other key above.
const CURRENCY_RE = /^[A-Z]{3}$/;

// Small, self-contained, unexported preview render - JUST for the length check below, kept
// deliberately independent of src/lib/sage.ts's own (also small) renderBillNoTemplate rather
// than importing it, so this module's contract stays "shape-validate only, no defaulting/
// resolution" (same precedent as the tax-detail keys' DEFAULT_EXEMPT_TAX_DETAIL living in
// sage.ts, not here). Both implementations do the same trivial substring replace - if the
// token syntax ever changes, update both.
function previewRenderedLength(template: string): number {
  return template.replace(/\{YYYYMMDD\}/g, "20260811").replace(/\{SEQ\}/g, "000").length;
}

function validateBillNoTemplate(value: string): void {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new Error("invalid value for sageBillNoTemplate: template cannot be empty");
  }
  const tokens: string[] = trimmed.match(BILL_NO_TEMPLATE_TOKEN_RE) ?? [];
  const unknownTokens = [...new Set(tokens.filter((t) => !KNOWN_BILL_NO_TEMPLATE_TOKENS.has(t)))];
  if (unknownTokens.length > 0) {
    throw new Error(`invalid value for sageBillNoTemplate: unknown template token(s): ${unknownTokens.join(", ")}`);
  }
  if (!tokens.includes("{SEQ}")) {
    throw new Error("invalid value for sageBillNoTemplate: template must contain {SEQ} (uniqueness is load-bearing)");
  }
  const withoutTokens = trimmed.replace(BILL_NO_TEMPLATE_TOKEN_RE, "");
  if (!BILL_NO_TEMPLATE_LITERAL_RE.test(withoutTokens)) {
    throw new Error(
      "invalid value for sageBillNoTemplate: template may only contain letters, numbers, spaces, and . _ / - outside {YYYYMMDD}/{SEQ}"
    );
  }
  const renderedLength = previewRenderedLength(trimmed);
  if (renderedLength > MAX_BILL_NO_TEMPLATE_RENDERED_LENGTH) {
    throw new Error(
      `invalid value for sageBillNoTemplate: rendered template is too long (${renderedLength} chars, max ${MAX_BILL_NO_TEMPLATE_RENDERED_LENGTH})`
    );
  }
}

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
  if (SAGE_TAX_DETAIL_KEYS.has(key as SettingKey)) {
    if (value.trim() === "") {
      throw new Error(`invalid value for ${key}: must be a non-empty string`);
    }
    // Stored trimmed - Sage's TAX_DETAILID match is exact-string, so stray leading/trailing
    // whitespace here would silently break the Sage import rather than fail loudly.
    value = value.trim();
  }
  if (key === "sageBillNoTemplate") {
    validateBillNoTemplate(value);
    value = value.trim();
  }
  if (key === "homeCurrency" && !CURRENCY_RE.test(value)) {
    throw new Error("invalid value for homeCurrency: must be a 3-letter ISO-4217 code (e.g. USD)");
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
