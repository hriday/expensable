// GenericCsvAdapter (Spec E Task 6): one config-driven CSV mapper shared by every non-Sage
// export target (quickbooks/xero/netsuite/custom-csv) — a target's "adapter" is really just
// this same builder plus whichever GenericCsvConfig finance saved for it in
// exportConfig[targetId] (Task 7 will add finance-facing presets that pre-fill that config for
// quickbooks/xero/netsuite; this task only builds the mapper + field catalog they'll draw on).
//
// Unlike sage-intacct.ts, there is no sensible per-field default here (which columns to emit,
// in what order, is entirely finance's choice) — so validateConfig requires the WHOLE
// GenericCsvConfig shape to be present and valid, not "every field optional, defaults apply".
import { loadExportRows, type ExportRow } from "../rows";
import { db } from "@/lib/db";
import type { ExportAdapter, ExportConfigField, ExportContext, ExportResult } from "../adapter";

// ---- field catalog -----------------------------------------------------------------------

export type FieldId =
  | "date"
  | "merchant"
  | "glCode"
  | "category"
  | "amount"
  | "currency"
  | "cadAmount"
  | "taxCad"
  | "reclaimableCad"
  | "jurisdiction"
  | "entity"
  | "department"
  | "owner"
  | "report"
  | "reason"
  | "reportTotalCad"
  | "billNo"
  | "exportedAt";

export interface GenericCsvConfig {
  columns: { field: FieldId; header: string }[];
  grouping: "per-receipt" | "per-report";
  dateFormat: "iso" | "us" | "eu";
  decimalPlaces: number;
  delimiter: "," | ";" | "\t";
  includeHeader: boolean;
  filenameTemplate: string;
}

const DATE_FORMATS = ["iso", "us", "eu"] as const;
const GROUPINGS = ["per-receipt", "per-report"] as const;
const DELIMITERS = [",", ";", "\t"] as const;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

// All date fields (ExportRow.date, the only Date on the row) are stored/read as UTC instants
// (see loadExportRows) — formatted in UTC here too, so a receipt's purchaseDate never shifts
// to a neighboring day depending on the server's local timezone.
function formatDate(d: Date, format: GenericCsvConfig["dateFormat"]): string {
  const y = d.getUTCFullYear();
  const m = pad2(d.getUTCMonth() + 1);
  const day = pad2(d.getUTCDate());
  switch (format) {
    case "us":
      return `${m}/${day}/${y}`;
    case "eu":
      return `${day}/${m}/${y}`;
    case "iso":
    default:
      return `${y}-${m}-${day}`;
  }
}

function formatNumber(n: number, decimalPlaces: number): string {
  return n.toFixed(decimalPlaces);
}

function str(v: string | null | undefined): string {
  return v ?? "";
}

// FIELD_CATALOG: pure row -> string projections, one per FieldId. Takes the config too (not
// just the row) because date/numeric formatting is config-driven (dateFormat/decimalPlaces),
// not fixed — the same row renders differently depending on what finance configured for this
// target.
export const FIELD_CATALOG: Record<FieldId, (row: ExportRow, cfg: GenericCsvConfig) => string> = {
  date: (row, cfg) => formatDate(row.date, cfg.dateFormat),
  merchant: (row) => str(row.merchant),
  glCode: (row) => str(row.glCode),
  category: (row) => str(row.category),
  // NaN is the sentinel groupPerReport uses for "this per-report row mixes currencies, the
  // original-currency amount is meaningless" — render blank, not "NaN". amount stays typed
  // `number` (ExportRow has no room for a string here), so NaN is the only in-band way to
  // carry "no valid value" through without widening the shared row type.
  amount: (row, cfg) => (Number.isNaN(row.amount) ? "" : formatNumber(row.amount, cfg.decimalPlaces)),
  currency: (row) => row.currency,
  cadAmount: (row, cfg) => formatNumber(row.cadAmount, cfg.decimalPlaces),
  taxCad: (row, cfg) => formatNumber(row.taxCad, cfg.decimalPlaces),
  reclaimableCad: (row, cfg) => formatNumber(row.reclaimableCad, cfg.decimalPlaces),
  jurisdiction: (row) => str(row.jurisdiction),
  entity: (row) => row.entityCode,
  department: (row) => str(row.department),
  owner: (row) => row.owner,
  report: (row) => row.reportName,
  reason: (row) => str(row.reason),
  reportTotalCad: (row, cfg) => formatNumber(row.reportTotalCad, cfg.decimalPlaces),
  // Generic target: no BILL_NO of its own (that's Sage-only) — this just surfaces whatever
  // sageBillNo (if any) happens to already be stored, blank otherwise. Most generic configs
  // simply won't include this column.
  billNo: (row) => row.billNo ?? "",
  exportedAt: (row) => (row.exportedAt ? row.exportedAt.toISOString() : ""),
};

const FIELD_IDS = new Set<string>(Object.keys(FIELD_CATALOG));

// ---- per-report grouping -------------------------------------------------------------------

// Collapses every report's receipts into a single row when grouping === "per-report".
// Documented rule (brief calls out the ambiguity - this is the chosen, simplest option):
//  - cadAmount/taxCad/reclaimableCad are SUMMED across the report's receipts — these are
//    already CAD-normalized (loadExportRows), so adding them is always meaningful regardless
//    of what currency each underlying receipt was purchased in.
//  - The original-currency `amount` is NOT safe to sum across receipts unless every receipt
//    in the report shares the same non-null `currency` — 100 USD + 50 EUR is not "150" of
//    anything. So: if every receipt's currency matches, `amount` = sum of amounts and
//    `currency` = that shared currency (still correct/useful for the common single-currency
//    report). Otherwise both `amount` and `currency` are blanked ("") rather than shipping a
//    meaningless cross-currency total — the CAD fields remain the correct total to use.
//    (amount stays typed `number`; NaN is the in-band sentinel FIELD_CATALOG.amount checks
//    for and renders as "" — see there.)
//  - Every other field (including per-receipt fields like merchant/glCode/category/date, and
//    report-level fields like report/reportTotalCad/billNo/exportedAt, which are already
//    identical across every receipt of one report) takes the FIRST receipt's value, where
//    "first" is loadExportRows's own receipt ordering (orderBy: createdAt asc) - so the result
//    is deterministic and stable across re-exports of unchanged data, not an arbitrary pick.
function groupPerReport(rows: ExportRow[]): ExportRow[] {
  const order: string[] = [];
  const byReport = new Map<string, ExportRow[]>();
  for (const row of rows) {
    if (!byReport.has(row.reportId)) {
      byReport.set(row.reportId, []);
      order.push(row.reportId);
    }
    byReport.get(row.reportId)!.push(row);
  }
  return order.map((reportId) => {
    const receipts = byReport.get(reportId)!;
    const first = receipts[0];
    const sameCurrency = receipts.every((r) => r.currency && r.currency === first.currency);
    return {
      ...first,
      amount: sameCurrency ? receipts.reduce((sum, r) => sum + r.amount, 0) : NaN,
      currency: sameCurrency ? first.currency : "",
      cadAmount: receipts.reduce((sum, r) => sum + r.cadAmount, 0),
      taxCad: receipts.reduce((sum, r) => sum + r.taxCad, 0),
      reclaimableCad: receipts.reduce((sum, r) => sum + r.reclaimableCad, 0),
    };
  });
}

// ---- CSV escaping ---------------------------------------------------------------------------

// Same formula-injection guard as src/lib/csv.ts's csvField (a leading =+-@ or a leading
// TAB/CR is an Excel/Sheets formula lead-in; merchant/reason are attacker-influenceable free
// text) — reimplemented locally rather than imported because toCsv is comma-only and this
// builder's delimiter is configurable (comma/semicolon/tab).
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;
const PURE_NUMBER = /^-?\d+(\.\d+)?$/;

function escapeField(value: string, delimiter: string): string {
  let raw = value;
  if (FORMULA_TRIGGER.test(raw) && !PURE_NUMBER.test(raw)) raw = `'${raw}`;
  const needsQuoting = raw.includes(delimiter) || raw.includes('"') || raw.includes("\n") || raw.includes("\r");
  if (!needsQuoting) return raw;
  return `"${raw.replace(/"/g, '""')}"`;
}

// ---- builder ----------------------------------------------------------------------------

// PURE: no db access, no Date.now() — same rows + same cfg always produce the same string.
// Callers (build() below, and every test in tests/unit/generic-csv-adapter.test.ts) supply
// rows already loaded via loadExportRows.
export function buildGenericCsv(rows: ExportRow[], cfg: GenericCsvConfig): string {
  const grouped = cfg.grouping === "per-report" ? groupPerReport(rows) : rows;
  const lines: string[] = [];
  if (cfg.includeHeader) {
    lines.push(cfg.columns.map((c) => escapeField(c.header, cfg.delimiter)).join(cfg.delimiter));
  }
  for (const row of grouped) {
    lines.push(
      cfg.columns.map((c) => escapeField(FIELD_CATALOG[c.field](row, cfg), cfg.delimiter)).join(cfg.delimiter)
    );
  }
  if (lines.length === 0) return "";
  // Same UTF-8 BOM convention as src/lib/csv.ts's toCsv, so Excel opens generic-csv output
  // (merchant names etc. may contain non-ASCII) without mangling the encoding.
  return "﻿" + lines.map((line) => `${line}\r\n`).join("");
}

// ---- filename -----------------------------------------------------------------------------

function ymdCompact(d: Date): string {
  return `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
}

// renderFilename: only token supported today is {YYYYMMDD} (the brief's one binding
// requirement) - a literal template with no tokens just passes through unchanged.
export function renderFilename(template: string, now: Date = new Date()): string {
  return template.replace(/\{YYYYMMDD\}/g, ymdCompact(now));
}

// ---- validateConfig -----------------------------------------------------------------------

function validateConfig(config: unknown): void {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error("invalid generic csv config: must be an object");
  }
  const c = config as Record<string, unknown>;

  if (!Array.isArray(c.columns) || c.columns.length === 0) {
    throw new Error("invalid generic csv config: columns must be a non-empty array");
  }
  for (const col of c.columns) {
    if (typeof col !== "object" || col === null) {
      throw new Error("invalid generic csv config: each column must be an object with field/header");
    }
    const { field, header } = col as Record<string, unknown>;
    if (typeof field !== "string" || !FIELD_IDS.has(field)) {
      throw new Error(`invalid generic csv config: unknown column field "${String(field)}"`);
    }
    if (typeof header !== "string" || header.trim() === "") {
      throw new Error("invalid generic csv config: each column must have a non-empty header");
    }
  }

  if (typeof c.grouping !== "string" || !(GROUPINGS as readonly string[]).includes(c.grouping)) {
    throw new Error(`invalid generic csv config: grouping must be one of ${GROUPINGS.join(", ")}`);
  }
  if (typeof c.dateFormat !== "string" || !(DATE_FORMATS as readonly string[]).includes(c.dateFormat)) {
    throw new Error(`invalid generic csv config: dateFormat must be one of ${DATE_FORMATS.join(", ")}`);
  }
  if (typeof c.delimiter !== "string" || !(DELIMITERS as readonly string[]).includes(c.delimiter)) {
    throw new Error('invalid generic csv config: delimiter must be one of "," ";" or tab');
  }
  if (
    typeof c.decimalPlaces !== "number" ||
    !Number.isInteger(c.decimalPlaces) ||
    c.decimalPlaces < 0 ||
    c.decimalPlaces > 6
  ) {
    throw new Error("invalid generic csv config: decimalPlaces must be an integer between 0 and 6");
  }
  if (typeof c.includeHeader !== "boolean") {
    throw new Error("invalid generic csv config: includeHeader must be a boolean");
  }
  if (typeof c.filenameTemplate !== "string" || c.filenameTemplate.trim() === "") {
    throw new Error("invalid generic csv config: filenameTemplate must be a non-empty string");
  }
}

// ---- configSchema (settings-page form descriptor) ------------------------------------------

const configSchema: ExportConfigField[] = [
  {
    key: "columns",
    label: "Columns",
    type: "columns",
    help: "Which fields to export, in order, with the header text finance wants in row 1.",
  },
  {
    key: "grouping",
    label: "Row grouping",
    type: "select",
    options: [
      { value: "per-receipt", label: "One row per receipt" },
      { value: "per-report", label: "One row per report (amounts summed)" },
    ],
  },
  {
    key: "dateFormat",
    label: "Date format",
    type: "select",
    options: [
      { value: "iso", label: "YYYY-MM-DD" },
      { value: "us", label: "MM/DD/YYYY" },
      { value: "eu", label: "DD/MM/YYYY" },
    ],
  },
  { key: "decimalPlaces", label: "Decimal places", type: "number" },
  {
    key: "delimiter",
    label: "Delimiter",
    type: "select",
    options: [
      { value: ",", label: "Comma" },
      { value: ";", label: "Semicolon" },
      { value: "\t", label: "Tab" },
    ],
  },
  { key: "includeHeader", label: "Include header row", type: "toggle" },
  {
    key: "filenameTemplate",
    label: "Filename template",
    type: "text",
    help: "Token: {YYYYMMDD} (today's date).",
  },
];

// ---- build --------------------------------------------------------------------------------

// Guards, stamps exportedAt, and writes an audit row for every report that contributed a row
// (each id that resolved to an APPROVED report via loadExportRows) — brought to parity with
// Sage's buildSageExportOnce now that ExportContext carries actorId/reexport/targetId end to
// end:
//  - Self-dealing (SoD) guard: the acting FINANCE user cannot export a report they own —
//    same rejection Sage enforces ("cannot export your own report"), same owner-first
//    ordering (checked before the already-exported guard).
//  - Already-exported guard: a report with exportedAt set is NOT silently re-stamped unless
//    ctx.reexport is set — matches Sage (throws "report(s) already exported" otherwise). The
//    stamp updateMany re-asserts `exportedAt: null` and compares count, so a concurrent
//    double-export can't both pass the guard and both stamp (same atomic race-loser detection
//    as Sage).
//  - Audit: one AuditLog row per report, in the SAME transaction as the stamp so audit+stamp
//    are atomic — action report.export (or report.reexport on a reexport), attributing
//    ctx.actorId, with the active targetId recorded in detail (the generic adapter instance is
//    shared across quickbooks/xero/netsuite/custom-csv, so the row must say which target).
// Sage's own path (buildSageExport) is unchanged; this only reaches parity for the generic
// targets. The CSV bytes are built from `rows` and are unaffected by any of this.
async function build(reportIds: string[], ctx: ExportContext): Promise<ExportResult> {
  const cfg = ctx.config as GenericCsvConfig;
  const rows = await loadExportRows(reportIds);
  const content = buildGenericCsv(rows, cfg);

  const exportedReportIds = [...new Set(rows.map((r) => r.reportId))];
  if (exportedReportIds.length > 0) {
    await db.$transaction(async (tx) => {
      const reports = await tx.expenseReport.findMany({
        where: { id: { in: exportedReportIds } },
        select: { id: true, name: true, ownerId: true, exportedAt: true },
      });

      // Self-dealing (SoD): reject any report the actor themself owns — deliberately BEFORE
      // the already-exported check, mirroring buildSageExportOnce's owner-first ordering.
      if (ctx.actorId) {
        const ownReports = reports.filter((r) => r.ownerId === ctx.actorId);
        if (ownReports.length > 0) {
          throw new Error(`cannot export your own report: ${ownReports.map((r) => r.name).join(", ")}`);
        }
      }

      if (!ctx.reexport) {
        const alreadyExported = reports.filter((r) => r.exportedAt !== null);
        if (alreadyExported.length > 0) {
          throw new Error(`report(s) already exported: ${alreadyExported.map((r) => r.name).join(", ")}`);
        }
        const flipped = await tx.expenseReport.updateMany({
          where: { id: { in: exportedReportIds }, exportedAt: null },
          data: { exportedAt: new Date() },
        });
        if (flipped.count !== exportedReportIds.length) {
          throw new Error("report(s) already exported: lost the race to a concurrent export");
        }
      }

      const action = ctx.reexport ? "report.reexport" : "report.export";
      for (const report of reports) {
        await tx.auditLog.create({
          data: {
            actorId: ctx.actorId ?? null,
            action,
            targetType: "ExpenseReport",
            targetId: report.id,
            detail: { reportName: report.name, target: ctx.targetId ?? null },
          },
        });
      }
    });
  }

  return {
    filename: renderFilename(cfg.filenameTemplate),
    mimeType: "text/csv",
    content,
  };
}

// The SAME instance is registered under all four non-sage target ids (registry.ts) - "id"
// here is the canonical one ("custom-csv"); quickbooks/xero/netsuite resolve to this exact
// object too, distinguished only by which exportConfig[targetId] slice ctx.config carries.
export const genericCsvAdapter: ExportAdapter = {
  id: "custom-csv",
  label: "CSV export",
  kind: "file",
  build,
  configSchema,
  validateConfig,
};
