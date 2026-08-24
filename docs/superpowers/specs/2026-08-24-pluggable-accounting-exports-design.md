# Pluggable Accounting Exports — Design (Spec E)

**Status:** Design (brainstorming output) — awaiting review before `writing-plans`.

**Repo:** `expensable` (the open-source line). Workstream **E** of the OSS program (A config-
provisioning, B pluggable-auth, C deploy-flexibility, D1 go-public — all shipped; the repo is now
public at github.com/hriday/expensable).

## Goal

Generalize the Sage-Intacct-only accounting export into a small **adapter abstraction** so a
self-hoster can export approved expense reports in the format their accounting system wants —
Sage Intacct today, plus a **user-configurable CSV** with **QuickBooks / Xero / NetSuite presets** —
and de-Sage-ify the config model so the schema and settings aren't named after one vendor. File
export only; live accounting APIs are out of scope.

## Architecture

An **`ExportAdapter`** interface with two implementations behind a registry: the existing Sage logic
moved verbatim into a **`SageIntacctAdapter`** (byte-identical output), and one config-driven
**`GenericCsvAdapter`** that maps expense data to CSV per a saved configuration. QuickBooks, Xero and
NetSuite ship as **preset configurations** of the generic adapter, not bespoke code, so an
accounting tool nobody anticipated is still reachable via a custom mapping. The finance export route
dispatches to whichever adapter `activeExportTarget` names. The Sage-named config
(`Category.sageCode`, the `AppSetting` `sage*` keys, `ExpenseReport.sageExportedAt`) is renamed to
neutral names, with one Prisma migration + one data migration carrying existing values forward.

## Tech stack

Next.js 15 App Router, Prisma/Postgres, the existing `src/lib/csv.ts` (`toCsv`/`CsvColumn`), the
typed settings accessor `src/lib/settings.ts` (key/value over `AppSetting`), and the finance query
layer (`src/lib/finance.ts`). No new runtime dependency.

## Global Constraints

- **Sage output is byte-for-byte unchanged.** The `SageIntacctAdapter` reproduces today's CSV exactly
  (header, columns, BILL_NO templating + atomic day-sequence assignment, LOCATION_ID/DEPT_ID
  dimensions, tax-detail IDs, retry-on-race). A golden-file test pins this.
- **The export settings UI must be clean and well-designed** — grouped, clear hierarchy, not a raw
  wall of fields. (The earlier settings card was called out as ugly; the new one is a deliberate
  improvement.)
- **No data loss in the migration.** Existing `sageCode`, the five `sage*` settings, and
  `sageExportedAt` values migrate forward into the new shape; a report already Sage-exported stays
  marked exported and keeps its BILL_NO.
- **No client/DCBank data** anywhere (repo-wide `no-client-data` guard; presets use generic column
  names only).
- DB tests need the consent env `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes, go ahead and reset
  the test db"`; installs use `npm ci --legacy-peer-deps`.
- The existing ad-hoc finance CSV dump (`/api/finance/export`) is a reporting export, **not** an
  accounting export, and is left as-is.

---

## 1. The `ExportAdapter` interface & registry

`src/lib/export/adapter.ts`:

```ts
export type ExportTargetId = "sage-intacct" | "quickbooks" | "xero" | "netsuite" | "custom-csv";

export interface ExportResult { filename: string; mimeType: string; content: string; }

export interface ExportAdapter {
  id: ExportTargetId;
  label: string;                         // "Sage Intacct", "QuickBooks Online (CSV)", …
  // Builds the export for the given APPROVED report ids. `settings` is the resolved app settings;
  // `config` is this target's slice of exportConfig (see §4). Marks reports exported (§6) inside
  // its own transaction, exactly as Sage does today.
  build(reportIds: string[], ctx: ExportContext): Promise<ExportResult>;
  // Declarative description of this target's config for the settings UI (§5).
  configSchema: ExportConfigField[];
}
```

`src/lib/export/registry.ts` maps each `ExportTargetId` to its adapter instance. `quickbooks`,
`xero`, `netsuite` and `custom-csv` all resolve to the **same** `GenericCsvAdapter` instance,
differing only by the preset config applied (§3). `resolveAdapter(id)` returns the adapter;
`activeAdapter(settings)` reads `activeExportTarget`.

## 2. `SageIntacctAdapter` (refactor, output unchanged)

Move the current `src/lib/sage.ts` logic behind the interface as
`src/lib/export/adapters/sage-intacct.ts`. Its `build()` wraps today's `buildSageExport` verbatim —
the 56-column header, `renderBillNoTemplate`, the atomic BILL_NO day-sequence assignment with the
`@@unique([sageBillDate, sageBillSeq])` backstop and the one-retry wrapper, per-line LOCATION_ID
(receipt entity) / DEPT_ID (owner department), tax-detail resolution, and the exported-marking
transaction. Only two things change:
- it reads `ACCT_NO` from `category.glCode` (renamed from `sageCode`, §4) — same value, new column;
- it reads its settings (`billNoTemplate`, `taxDetailTaxable`, `taxDetailExempt`, `locationId`,
  `deptId`) from `exportConfig["sage-intacct"]` (§4) instead of top-level `sage*` keys.
The tested behavior and byte output do not change.

## 3. `GenericCsvAdapter` (config-driven) + presets

`src/lib/export/adapters/generic-csv.ts`. Builds a CSV from a saved configuration:

- **Field catalog** — a fixed set of mappable expense fields, each a pure `(row) => string`
  projection over the finance query result: `date`, `merchant`, `glCode`, `category`, `amount`,
  `currency`, `cadAmount`, `taxCad`, `reclaimableCad`, `jurisdiction`, `entity`, `department`,
  `owner`, `report`, `reason`, `reportTotalCad`, `billNo` (blank for non-Sage), `exportedAt`.
- **Config shape** (`GenericCsvConfig`): `columns: { field: FieldId; header: string }[]` (order =
  array order), `grouping: "per-receipt" | "per-report"`, `dateFormat: "iso" | "us" | "eu"`,
  `decimalPlaces: number`, `delimiter: "," | ";" | "\t"`, `includeHeader: boolean`,
  `filenameTemplate: string` (e.g. `expensable-{YYYYMMDD}.csv`).
- **Presets** — `src/lib/export/presets.ts` exports a `GenericCsvConfig` for `quickbooks`, `xero`,
  `netsuite`: reasonable starting column layouts named for each tool's common bill/expense import
  (generic column headers only — a documented *starting point* the user adjusts, not a certified
  format). `custom-csv` starts from an empty/default config the user builds up.
- **Exported-marking**: after building, it marks the reports `exportedAt` in a transaction (no
  BILL_NO — that's Sage-specific).

The adapter is pure and unit-testable: given rows + config → deterministic CSV string.

## 4. Config model + migration (de-Sage-ify)

**Schema (Prisma) changes** — one migration `pluggable_exports`:
- `Category.sageCode` → **`Category.glCode`** (`String?`, column rename; the neutral GL/account code).
- `ExpenseReport.sageExportedAt` → **`ExpenseReport.exportedAt`** (column rename). The
  `sageBillDate` / `sageBillSeq` / `sageBillNo` columns and the `@@unique([sageBillDate, sageBillSeq])`
  backstop **stay** — they are Sage-adapter-owned state (bill-number sequencing is Sage-specific and
  structurally constrained; other adapters never assign one).

**Settings (`AppSetting` key/value + `settings.ts` accessor) changes:**
- Remove the five Sage keys from the `SettingKey` allowlist + their per-key validators:
  `sageLocationId`, `sageDeptId`, `sageTaxDetailTaxable`, `sageTaxDetailExempt`, `sageBillNoTemplate`.
- Add two keys: **`activeExportTarget`** (validated against the `ExportTargetId` set; default
  `"sage-intacct"` preserves current behavior for an upgrading install) and **`exportConfig`** (a
  JSON string; validated by the active adapter's `configSchema` on write).
- `exportConfig` holds a per-target object, e.g.
  `{ "sage-intacct": { billNoTemplate, taxDetailTaxable, taxDetailExempt, locationId, deptId },
     "custom-csv": { columns, grouping, … } }`.

**Data migration** (runs in the same migration, as SQL or a follow-up script the migration invokes):
for each existing Sage key row, write its value into `exportConfig["sage-intacct"].<field>`, set
`activeExportTarget="sage-intacct"`, then delete the old key rows. `qcRegistered` and `homeCurrency`
are tax/reporting settings, not Sage-export settings — they stay top-level, untouched.

**Spec-A config bundle** (`src/lib/config-io.ts`, `src/lib/config-csv.ts`): update the export/import
bundle and the category CSV to use `glCode` (was `sageCode`) and to carry `activeExportTarget` +
`exportConfig` (was the flat `sage*` settings). Bump the bundle's version tag; on import, accept the
old `sageCode`/`sage*` shape and map it forward (so a config bundle exported before E still imports).

## 5. Finance UI (clean)

- The `/finance/sage` page becomes **`/finance/export`** (keep a redirect from the old path). It gains
  a **target selector** (the configured `activeExportTarget`, changeable by finance) and shows the
  exportable / already-exported report lists (unchanged logic, now keyed on `exportedAt`) with a
  **Download** button that hits the dispatch route (§6).
- The settings card (`SageExportSettingsCard` → `ExportSettingsCard`) becomes a **per-target config
  panel** driven by the active adapter's `configSchema`: for Sage, the existing fields (bill-no
  template, tax-detail IDs, location/dept) in a clean grouped layout; for the CSV targets, a tidy
  column-mapping editor (add/remove/reorder columns, pick field + header, grouping + format
  controls) with the preset picker. **Design bar: considered spacing, clear section grouping and
  labels, sensible defaults — explicitly not the earlier ugly version.** Reuse the app's existing
  form primitives and token styles.
- Admin → Configuration (Spec A) surfaces `glCode` where it showed `sageCode`.

## 6. Export dispatch + exported-state

- `src/app/api/finance/export-accounting/route.ts` (or the existing `/api/finance/sage` generalized):
  `POST { reportIds }` → `requireRoleOr403("FINANCE","ADMIN")` + origin check → resolve the active
  adapter → `adapter.build(reportIds, ctx)` → stream the file (`Content-Disposition` from
  `result.filename`, type `result.mimeType`). Errors surface the adapter's messages (missing glCode,
  unconfigured tax detail, etc.) as today.
- The exportable list = APPROVED reports with `exportedAt = null`; the exported list = `exportedAt`
  set (with the Paid column). `setReportPaid` continues to require `exportedAt` (renamed from
  `sageExportedAt`).

## 7. Testing

- **Sage byte-identical**: a golden-file test asserts the `SageIntacctAdapter` output equals a stored
  fixture for a fixed set of seeded reports (the current sage.ts tests move/extend to the adapter).
  BILL_NO assignment, day-sequence race backstop, tax detail, dimensions all keep their existing DB
  tests.
- **Generic CSV**: unit tests for the pure builder — column order/headers, `per-receipt` vs
  `per-report` grouping, date/decimal/delimiter formatting, `includeHeader`, filename template,
  blank `billNo` for non-Sage.
- **Presets**: each of quickbooks/xero/netsuite produces its expected header + a representative row.
- **Migration**: a test that seeds the OLD shape (`sageCode`, the five `sage*` keys,
  `sageExportedAt`), runs the migration, and asserts `glCode` carries the code, `exportConfig
  ["sage-intacct"]` carries the settings, `activeExportTarget="sage-intacct"`, `exportedAt` carries
  the timestamp, and a previously-exported report is still exported with its BILL_NO intact.
- **Config bundle**: round-trip export/import with `glCode`/`exportConfig`; and importing an
  old-shape bundle (`sageCode`/`sage*`) maps forward.
- **Dispatch/route**: FINANCE-gated; the active target drives which adapter builds; unknown/absent
  target handled.
- Full suite + build + lint green; `no-client-data` green.

## 8. Out of scope

- Live accounting APIs (QBO/Xero/NetSuite OAuth + push) — file export only.
- Certified/round-trip-guaranteed formats — presets are documented starting points.
- The ad-hoc finance CSV dump (`/api/finance/export`) — unchanged.
- Multi-currency reshaping, new tax logic, or GL-account validation beyond what exists.
- Per-target *live* field discovery — the field catalog is fixed.

## Open decisions (resolved in brainstorming)

1. Non-Sage targets = **configurable-CSV engine + named presets** (QuickBooks/Xero/NetSuite as preset
   configs; custom mode); Sage stays a bespoke adapter. ✅
2. Config model = **full de-Sage-ify** with a migration: `sageCode`→`glCode`, `sage*` settings →
   `exportConfig` JSON + `activeExportTarget`, `sageExportedAt`→`exportedAt`; values migrated forward. ✅
3. **File export only** (no live APIs). ✅
4. Sage adapter output **byte-for-byte preserved**; the export **settings UI is a clean redesign**
   (the earlier version was ugly). ✅
5. The public install already ships **zero categories** (confirmed) — no category removal needed. ✅
