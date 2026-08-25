// SageIntacctAdapter (Spec E Task 5): wraps the existing Sage Intacct AP bill-import CSV logic
// (src/lib/sage.ts's buildSageExport) behind the ExportAdapter interface. build() deliberately
// keeps calling buildSageExport's OWN query/transaction rather than the shared loadExportRows
// loader (./rows) — buildSageExport does far more than load rows: BILL_NO assignment, the
// exportedAt stamp + audit log, the not-approved/self-export/already-exported/tax-detail
// validation, and the @@unique([sageBillDate,sageBillSeq]) backstop, all inside one db
// transaction. Re-plumbing that onto the generic loader would risk changing the CSV
// byte-for-byte, which the plan calls out as the one thing this task must never do — see
// tests/db/sage-adapter-golden.test.ts for the guard. buildSageExport already reads its own
// config out of exportConfig["sage-intacct"] via getExportConfigField (Spec E Task 3), so this
// adapter doesn't need to thread ctx.config through to it.
import { buildSageExport, DEFAULT_BILL_NO_TEMPLATE, renderBillNoTemplate } from "@/lib/sage";
import type { ExportAdapter, ExportConfigField, ExportContext, ExportResult } from "../adapter";

function ymdCompact(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

const configSchema: ExportConfigField[] = [
  {
    key: "billNoTemplate",
    label: "BILL_NO template",
    type: "text",
    help: `Tokens: {YYYYMMDD} and {SEQ} (required in every template). Default when unset: ${DEFAULT_BILL_NO_TEMPLATE}`,
  },
  {
    key: "taxDetailTaxable",
    label: "Taxable TAX_DETAILID",
    type: "text",
    help: "Sage tax detail name applied to a line with tax > 0. Required before any taxed receipt can export — there is no default.",
  },
  {
    key: "taxDetailExempt",
    label: "Exempt TAX_DETAILID",
    type: "text",
    help: 'Sage tax detail name applied to a zero-tax line. Defaults to "GST Exempt Purchase" when unset.',
  },
  {
    key: "locationId",
    label: "Default LOCATION_ID",
    type: "text",
    help: "Reserved for a future fallback — LOCATION_ID is currently always taken from the receipt's own entity, not this value.",
  },
  {
    key: "deptId",
    label: "Default DEPT_ID",
    type: "text",
    help: "Reserved for a future fallback — DEPT_ID is currently always taken from the receipt owner's department, not this value.",
  },
];

// ---- validateConfig ---------------------------------------------------------------------
// Re-homed from src/lib/settings.ts's setSettingTx, which dropped this deep validation when
// sageBillNoTemplate/sageTaxDetailTaxable/sageTaxDetailExempt stopped being their own
// top-level AppSetting keys (Spec E Task 3) — see that commit's diff for the original. Same
// rule set, same error-message substrings (every bill-no-template error still contains the
// literal lowercase word "template", per Plan 20's binding requirement so callers can match
// /template/ uniformly), just re-targeted at fields of one exportConfig["sage-intacct"] object
// instead of three standalone setting rows.
const BILL_NO_TEMPLATE_TOKEN_RE = /\{[^}]*\}/g;
const KNOWN_BILL_NO_TEMPLATE_TOKENS = new Set(["{YYYYMMDD}", "{SEQ}"]);
// Allowed literal characters OUTSIDE the {YYYYMMDD}/{SEQ} tokens themselves.
const BILL_NO_TEMPLATE_LITERAL_RE = /^[A-Za-z0-9._/\- ]*$/;
const MAX_BILL_NO_TEMPLATE_RENDERED_LENGTH = 40;

// Reuses sage.ts's own renderBillNoTemplate (rather than a second hand-rolled preview
// renderer) for the length check, so this stays in lockstep with the actual rendering logic
// by construction instead of by convention.
function previewRenderedLength(template: string): number {
  return renderBillNoTemplate(template, "20260811", 0).length;
}

function validateBillNoTemplate(value: string): void {
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new Error("invalid value for billNoTemplate: template cannot be empty");
  }
  const tokens: string[] = trimmed.match(BILL_NO_TEMPLATE_TOKEN_RE) ?? [];
  const unknownTokens = [...new Set(tokens.filter((t) => !KNOWN_BILL_NO_TEMPLATE_TOKENS.has(t)))];
  if (unknownTokens.length > 0) {
    throw new Error(`invalid value for billNoTemplate: unknown template token(s): ${unknownTokens.join(", ")}`);
  }
  if (!tokens.includes("{SEQ}")) {
    throw new Error("invalid value for billNoTemplate: template must contain {SEQ} (uniqueness is load-bearing)");
  }
  const withoutTokens = trimmed.replace(BILL_NO_TEMPLATE_TOKEN_RE, "");
  if (!BILL_NO_TEMPLATE_LITERAL_RE.test(withoutTokens)) {
    throw new Error(
      "invalid value for billNoTemplate: template may only contain letters, numbers, spaces, and . _ / - outside {YYYYMMDD}/{SEQ}"
    );
  }
  const renderedLength = previewRenderedLength(trimmed);
  if (renderedLength > MAX_BILL_NO_TEMPLATE_RENDERED_LENGTH) {
    throw new Error(
      `invalid value for billNoTemplate: rendered template is too long (${renderedLength} chars, max ${MAX_BILL_NO_TEMPLATE_RENDERED_LENGTH})`
    );
  }
}

const TAX_DETAIL_FIELDS = ["taxDetailTaxable", "taxDetailExempt"] as const;

function validateTaxDetailName(field: (typeof TAX_DETAIL_FIELDS)[number], value: string): void {
  if (value.trim() === "") {
    throw new Error(`invalid value for ${field}: must be a non-empty string`);
  }
}

// Validates (and, on success, trims in place — same "stored trimmed" convention the removed
// settings.ts code used, since Sage's TAX_DETAILID/BILL_NO match is exact-string and stray
// whitespace would silently break the Sage import) whichever of the five fields are present.
// Every field is OPTIONAL here: `config` is exportConfig["sage-intacct"] as a whole, and an
// unset field simply means "use the default" (billNoTemplate/taxDetailExempt) or "not
// configured yet" (taxDetailTaxable, which sage.ts's own build-time check blocks a TAXED
// export on, not this one — this is shape validation only, not a completeness check).
function validateConfig(config: unknown): void {
  if (config === undefined || config === null) return;
  if (typeof config !== "object" || Array.isArray(config)) {
    throw new Error("invalid sage-intacct config: must be an object");
  }
  const c = config as Record<string, unknown>;

  if (c.billNoTemplate !== undefined) {
    if (typeof c.billNoTemplate !== "string") {
      throw new Error("invalid value for billNoTemplate: must be a string");
    }
    validateBillNoTemplate(c.billNoTemplate);
    c.billNoTemplate = c.billNoTemplate.trim();
  }

  for (const field of TAX_DETAIL_FIELDS) {
    const value = c[field];
    if (value === undefined) continue;
    if (typeof value !== "string") {
      throw new Error(`invalid value for ${field}: must be a string`);
    }
    validateTaxDetailName(field, value);
    c[field] = value.trim();
  }

  // locationId/deptId (reserved, see configSchema above): no format rule ever existed for
  // these even back when they were their own sageLocationId/sageDeptId setting keys — just
  // trim if present, for the same exact-string-match hygiene as the fields above.
  for (const field of ["locationId", "deptId"] as const) {
    const value = c[field];
    if (typeof value === "string") c[field] = value.trim();
  }
}

async function build(reportIds: string[], ctx: ExportContext): Promise<ExportResult> {
  // ctx.actorId drives the "exported by" audit + self-dealing guard inside buildSageExport;
  // ctx.reexport re-downloads without re-stamping. Neither changes the CSV bytes — the golden
  // guard (tests/db/sage-adapter-golden.test.ts) still holds.
  const { csv } = await buildSageExport(reportIds, { reexport: ctx.reexport, actorId: ctx.actorId });
  return {
    filename: `sage-intacct-${ymdCompact(new Date())}.csv`,
    mimeType: "text/csv",
    content: csv,
  };
}

export const sageIntacctAdapter: ExportAdapter = {
  id: "sage-intacct",
  label: "Sage Intacct",
  kind: "file",
  build,
  configSchema,
  validateConfig,
};
