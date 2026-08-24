# Accounting export

Finance periodically exports approved reports to an accounting system as a
downloadable file, then marks the reports paid once the bank run
completes. This page documents the pluggable **export adapter** model, the
built-in targets, and how the two feed off `Category.glCode` and
`ExpenseReport.exportedAt`.

For the exported-then-paid state machine and audit trail, see
[`docs/flows.md`](./flows.md) Section 6. For provisioning `glCode` and the
export settings in bulk, see [`docs/configuration.md`](./configuration.md).

## 1. The adapter model

Every export target — Sage Intacct, QuickBooks, Xero, NetSuite, or a fully
custom CSV — plugs into the same `ExportAdapter` interface
(`src/lib/export/adapter.ts`):

```ts
interface ExportAdapter {
  id: ExportTargetId;
  label: string;
  build(reportIds: string[], ctx: ExportContext): Promise<ExportResult>;
  configSchema: ExportConfigField[];
  validateConfig(config: unknown): void;
}
```

- **`ExportContext`** — everything `build()` needs beyond the report ids:
  the full app `Settings`, this target's own `config` slice (from
  `exportConfig[targetId]`), the acting FINANCE/ADMIN user's `actorId`
  (for audit/self-dealing checks), and `reexport` (true when re-downloading
  an already-exported set without re-stamping `exportedAt`).
- **`ExportResult`** — `{ filename, mimeType, content }`, streamed straight
  back as the HTTP response.
- **`configSchema`** — a declarative list of form fields
  (`text`/`select`/`columns`/`toggle`/`number`) that drives a single,
  generic settings form (`ExportSettingsCard`) instead of a hand-coded page
  per target.
- **`validateConfig`** — throws with a message safe to surface to the
  caller when a saved config is invalid for this adapter; called by the
  settings-write route before anything is persisted.

`src/lib/export/registry.ts` maps each target id to its adapter:

```ts
const REGISTRY: Record<ExportTargetId, ExportAdapter> = {
  "sage-intacct": sageIntacctAdapter,
  quickbooks: genericCsvAdapter,
  xero: genericCsvAdapter,
  netsuite: genericCsvAdapter,
  "custom-csv": genericCsvAdapter,
};
```

Note that `quickbooks`, `xero`, `netsuite`, and `custom-csv` all resolve to
the **same** `genericCsvAdapter` instance — they're the identical
config-driven CSV mapper, distinguished only by which
`exportConfig[targetId]` slice is passed in as that request's `config`.
Sage Intacct is the one target with its own bespoke adapter and CSV shape.

`src/lib/export/targets.ts` is the source of truth for the target id list:

```ts
EXPORT_TARGET_IDS = ["sage-intacct", "quickbooks", "xero", "netsuite", "custom-csv"]
DEFAULT_EXPORT_TARGET = "sage-intacct"
```

## 2. Choosing a target

The **active** export target is one app-wide setting,
`activeExportTarget` (`src/lib/settings.ts`), validated on write against
`EXPORT_TARGET_IDS` and defaulting to `sage-intacct` on read when unset.

Finance chooses it from **Finance → Export** (`/finance/export`,
`ExportView.tsx`) — a dropdown that `POST`s to the dedicated
`/api/finance/export-target` endpoint (FINANCE/ADMIN gated, same-origin
checked). The dropdown only commits its UI state on a successful response;
on failure it reverts and surfaces the server's error. That page is also
where finance downloads exports and toggles reports paid — see Section 6.

Changing the active target does **not** touch any already-exported
report's data; it only changes which adapter the next `POST` to
`/api/finance/accounting-export` dispatches through.

## 3. Built-in targets

### Sage Intacct — the fully-worked bespoke target

`sage-intacct` (`src/lib/export/adapters/sage-intacct.ts`) wraps the
existing `buildSageExport` logic (`src/lib/sage.ts`) rather than the
shared row loader described in Section 5 — it needs its own transaction
for BILL_NO assignment, the export-stamp guard, and several Sage-specific
validations, and re-plumbing it onto the generic loader would risk
changing the CSV byte-for-byte (guarded by
`tests/db/sage-adapter-golden.test.ts`). See Section 4 for the full field
reference.

### The generic CSV engine

`quickbooks`, `xero`, `netsuite`, and `custom-csv` all share one
config-driven CSV builder (`src/lib/export/adapters/generic-csv.ts`): you
choose which columns to emit, in what order, with what header text, plus a
handful of format controls (row grouping, date format, decimal places,
delimiter, header row on/off, filename template). See Section 5.

### QuickBooks / Xero / NetSuite / custom-CSV presets

**These three named-product presets are starting points, not certified or
official import formats.** `src/lib/export/presets.ts` ships a default
`GenericCsvConfig` for each of `quickbooks`/`xero`/`netsuite` — a
plausible, conventionally-named column set for that product — plus a
minimal `custom-csv` default (date, merchant, GL code, CAD amount). A
target finance hasn't configured yet (`exportConfig[id]` absent, empty, or
invalid) falls back to its preset automatically
(`resolveGenericConfig` — never throws, never blocks an export on a
missing/broken config). Finance is expected to rename headers and
reorder/add/remove columns via the settings form (Section 5) to match
their real chart of accounts once they actually configure the target —
there is no promise the shipped preset matches any specific version of
QuickBooks, Xero, or NetSuite's own import tool.

Example — the shipped QuickBooks preset:

| Column | Field |
| --- | --- |
| Date | `date` |
| Vendor | `merchant` |
| Account | `glCode` |
| Amount | `amount` |
| Currency | `currency` |
| Memo | `reason` |

(Xero and NetSuite ship their own column sets under the same idea — see
`PRESETS` in `presets.ts` for the exact defaults.)

## 4. Sage Intacct fields

`sage-intacct`'s `configSchema` exposes five settings, all stored in
`exportConfig["sage-intacct"]`:

| Key | Purpose | Default |
| --- | --- | --- |
| `billNoTemplate` | The `BILL_NO` template rendered onto every line of an export batch. | `{YYYYMMDD}-{SEQ}-EXP` |
| `taxDetailTaxable` | Sage `TAX_DETAILID` applied to a line with tax > 0. | **none** — a taxed receipt cannot export until this is set |
| `taxDetailExempt` | Sage `TAX_DETAILID` applied to a zero-tax line. | `"GST Exempt Purchase"` |
| `locationId` | Reserved for a future fallback. | inert — see below |
| `deptId` | Reserved for a future fallback. | inert — see below |

**BILL_NO templating.** Two tokens are recognized: `{YYYYMMDD}` (the UTC
export day) and `{SEQ}` (that day's zero-padded, 3-digit, 0-based sequence
number, e.g. `000`, `001`, …, growing past 3 digits naturally rather than
truncating if a day's count ever exceeds 999). **`{SEQ}` is required in
every template** — validation rejects a template without it, because
uniqueness is load-bearing: `sageBillNo` carries a DB-level `@unique`
constraint, and `(sageBillDate, sageBillSeq)` a second, independent
`@@unique` backstop. Literal text outside the tokens is restricted to
`A-Za-z0-9._/-` and space, and the fully-rendered string is capped at 40
characters. The default template renders the first bill exported on
2026-08-11 as `20260811-000-EXP`.

Sequencing is stored **structurally** on `ExpenseReport` — `sageBillDate`
(UTC `YYYYMMDD` at assignment) and `sageBillSeq` (that day's sequence) —
not parsed back out of the rendered string, since a template change would
make that ambiguous. `sageBillNo` is assigned once, at first export, and
is **immutable** thereafter: a re-export reuses the stored value verbatim
even if the template has since changed, because Sage merges bills on a
`BILL_NO` collision and a re-rendered value could silently merge into the
wrong bill. A report exported before this column existed gets its trio
assigned lazily on its next re-download ("backfill-on-touch"). If a
concurrent export wins either uniqueness race, the whole export
transaction is retried exactly once before surfacing an error matching
`/bill number/`.

**Tax detail names.** Every CSV line carries one tax "trio": `TAX_LINE_NO`
(always `"1"`, even for a multi-component GST+PST receipt — the CAD
amounts are summed into one `TAX_AMOUNT`), `TAX_AMOUNT` (the receipt's
summed CAD tax), and `TAX_DETAILID` — the configured *taxable* name when
`TAX_AMOUNT > 0`, otherwise the configured (or default) *exempt* name. A
taxed line with no `taxDetailTaxable` configured blocks the **entire**
export up front (nothing partial is written); an all-exempt batch never
needs the taxable name at all. `AMOUNT` is **net** of tax
(`receiptCadAmount − taxCadTotal`) — a tip is not tax and stays in the net
amount.

**Reserved `locationId`/`deptId` — per-receipt, not global.** These two
config fields exist in `configSchema` (and are shown, disabled, in a
"Reserved" group in the settings UI) but do nothing today. `LOCATION_ID`
on every CSV line is always the receipt's own `entity.code`; `DEPT_ID` is
always the receipt owner's `department.code` (empty string when the owner
has no department — Sage treats it as optional, so a missing department
never blocks export). A report whose receipts span more than one entity
shows a "mixed" chip in the export UI so finance can reassign a receipt to
a single entity before exporting.

**File shape.** The output is a 56-column Sage Intacct AP bill-import CSV
(`SAGE_HEADER` in `src/lib/sage.ts`), sourced from a real Sage Intacct AP
Expense Import template — re-derive it from an actual export if the
column set ever changes; don't hand-edit it. Filename:
`sage-intacct-<YYYYMMDD>.csv`.

**Blocking errors** (message-matched by the route/UI, so the substrings
are stable): `/not approved/`, `/cannot export your own report/`
(self-dealing guard — a FINANCE/ADMIN actor can't export their own
report), `/already exported/`, `/missing sage code/` (a receipt's category
has no `glCode` — the error text itself still says "sage code", a
holdover from before the field was renamed), `/inactive entity/`,
`/tax exceeds/` (a receipt's tax total exceeds its own CAD amount — always
a data-entry error), `/sage tax detail/` (a taxed line exists but
`taxDetailTaxable` isn't configured), `/bill number/` (lost the BILL_NO
race twice in a row).

## 5. The CSV column mapper and format controls

For `quickbooks`/`xero`/`netsuite`/`custom-csv`, `ExportSettingsCard`
renders a column mapper on top of `GenericCsvConfig`:

```ts
interface GenericCsvConfig {
  columns: { field: FieldId; header: string }[];
  grouping: "per-receipt" | "per-report";
  dateFormat: "iso" | "us" | "eu";
  decimalPlaces: number;   // 0–6
  delimiter: "," | ";" | "\t";
  includeHeader: boolean;
  filenameTemplate: string; // {YYYYMMDD} token supported
}
```

**Columns.** Add, remove, and reorder rows of `field` (picked from the
field catalog below) + free-text `header` (the literal text written into
row 1). `validateConfig` requires the *whole* config to be present and
valid — unlike Sage's per-field-optional config, there's no sensible
per-field default for "which columns, in what order," so an
absent/half-written config falls back entirely to the target's preset
(Section 3) rather than partially applying.

**Field catalog** (`FieldId` in `generic-csv.ts`): `date`, `merchant`,
`glCode`, `category`, `amount`, `currency`, `cadAmount`, `taxCad`,
`reclaimableCad`, `jurisdiction`, `entity`, `department`, `owner`,
`report`, `reason`, `reportTotalCad`, `billNo`, `exportedAt`. All fields
read from the same `ExportRow` shared with Sage's row shape (Section 6),
so the same receipt always yields the same numbers regardless of target.

**Row grouping.** `per-receipt` (default) emits one row per receipt.
`per-report` collapses each report's receipts into a single row:
`cadAmount`/`taxCad`/`reclaimableCad` are summed (already CAD-normalized,
so always meaningful); the original-currency `amount` is summed too, but
only when every receipt in the report shares the same `currency` —
otherwise both `amount` and `currency` render blank rather than a
meaningless cross-currency total. Every other field takes the first
receipt's value (in `createdAt` order), which is stable across re-exports
of unchanged data.

**Format controls.** `dateFormat` (`iso` = `YYYY-MM-DD`, `us` =
`MM/DD/YYYY`, `eu` = `DD/MM/YYYY`; dates are read/formatted in UTC, so a
purchase date never shifts a day depending on server timezone),
`decimalPlaces` (0–6), `delimiter` (comma/semicolon/tab), `includeHeader`
(row 1 on/off), and `filenameTemplate` (only `{YYYYMMDD}` is a recognized
token).

**Output details.** Fields that look like a spreadsheet formula
(leading `=`, `+`, `-`, `@`, tab, or CR — merchant/reason are
attacker-influenceable free text) get a defensive leading apostrophe,
mirroring the same guard used elsewhere in the app's CSV output. The file
carries a UTF-8 BOM and CRLF line endings so it opens cleanly in Excel.

**Presets.** The "Load defaults" button in the settings form restores the
target's shipped preset (Section 3) into the form without saving — you
still need to hit Save to persist it.

## 6. How `glCode` feeds an export

`Category.glCode` (nullable `String`, formerly `sageCode`) is the GL/account
code an admin assigns per category in **Admin → Categories**. Every
adapter's row data carries it (`ExportRow.glCode`, sourced from
`receipt.category.glCode`):

- **Sage Intacct** requires it: any receipt whose category has no
  (non-blank) `glCode` blocks the entire export with `/missing sage code/`,
  named by category and merchant. Sage writes it into `ACCT_NO`.
- **Generic CSV targets** treat it as just another optional column
  (`glCode` field id) — include it, rename its header, or leave it out
  entirely; nothing enforces it's set.

## 7. Exported state and Paid

`ExpenseReport.exportedAt` (nullable `DateTime`, formerly
`sageExportedAt`) is null until a report's first successful export, then
app-managed thereafter:

- **Sage Intacct** stamps it inside the same transaction as the
  validation/build (an atomic conditional `updateMany WHERE exportedAt:
  null`, so a concurrent double-export can't both pass the check and both
  stamp), and audits `report.sage_export`.
- **Generic CSV targets** stamp it with a simpler, no-throw
  `updateMany WHERE exportedAt: null` after building the file — a report
  already stamped is left untouched rather than raising an
  already-exported error, and there's no audit row or self-dealing check
  on this path.

**Re-export.** `POST /api/finance/accounting-export?reexport=1` (the
"Re-download" action on already-exported reports in `/finance/export`)
re-renders the file without re-stamping `exportedAt`. For Sage, this also
backfills `sageBillDate`/`sageBillSeq`/`sageBillNo` for any legacy report
that predates BILL_NO and audits `report.sage_reexport` instead; for a
generic target it's effectively a no-op re-stamp (the WHERE clause is
already idempotent).

**Paid.** `PATCH /api/finance/reports/[id]/paid` sets
`paidAt`/`paidById`, and requires `exportedAt` to be set first —
`setReportPaid` enforces the export-then-pay ordering regardless of which
target was used. The "Already exported" table on `/finance/export` is
where finance toggles this per report.

## 8. Where the settings live

- **`/finance/export`** (`ExportView.tsx`) — pick the active target,
  download exports, re-download, and mark reports paid.
- **`/finance/rules`** and **`/admin/dimensions`** — both render the same
  `ExportSettingsCard`, driven entirely by the active adapter's
  `configSchema`, saving through `POST /api/finance/rules`
  (`{ targetId, config }`, FINANCE/ADMIN, adapter-validated before
  persisting). Changing the active target elsewhere changes which
  adapter's form these two pages render.
- **`/admin/categories`** — per-category `glCode`.
