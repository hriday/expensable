# Pluggable Accounting Exports Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Generalize the Sage-only accounting export into a pluggable adapter system (Sage + a config-driven CSV with QuickBooks/Xero/NetSuite presets) and de-Sage-ify the config model with a data-preserving migration.

**Architecture:** An `ExportAdapter` interface behind a registry. The existing `sage.ts` logic moves verbatim into a `SageIntacctAdapter` (byte-identical output). A config-driven `GenericCsvAdapter` maps a shared report→receipt row set to CSV; QuickBooks/Xero/NetSuite are preset configs of it. The Sage-named schema/settings are renamed to neutral names, values migrated forward. The finance page dispatches to the active target with a clean, redesigned settings UI.

**Tech Stack:** Next.js 15 App Router, Prisma/Postgres, existing `src/lib/csv.ts`, `src/lib/settings.ts`, `src/lib/finance.ts`.

**Spec:** `docs/superpowers/specs/2026-08-24-pluggable-accounting-exports-design.md`

## Global Constraints

- **Sage output byte-for-byte unchanged** — `SageIntacctAdapter` reproduces today's CSV exactly (header, BILL_NO templating + atomic day-sequence assignment with the `@@unique([sageBillDate, sageBillSeq])` backstop + one-retry wrapper, LOCATION_ID/DEPT_ID dimensions, tax-detail IDs). A golden-file test pins it.
- **Export settings UI is a clean redesign** — grouped, clear hierarchy, considered spacing; not a raw field wall (the earlier card was called ugly). Reuse existing form primitives/token styles.
- **No data loss** — `sageCode`, the five `sage*` settings, and `sageExportedAt` migrate forward; an already-exported report stays exported with its BILL_NO.
- **No client/DCBank data** — presets use generic column headers; `no-client-data` guard stays green.
- Each rename task must leave `npm run build` + `npm test` + `npm run lint` green (atomic rename across all references).
- DB tests need `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes, go ahead and reset the test db"`; install `npm ci --legacy-peer-deps`; there is NO postinstall hook so run `npx prisma generate` after schema changes.
- The ad-hoc finance CSV dump (`/api/finance/export`) is unrelated and stays as-is.

---

## File Structure

**Create:**
- `src/lib/export/adapter.ts` — `ExportAdapter`, `ExportResult`, `ExportContext`, `ExportTargetId`, `ExportConfigField` types.
- `src/lib/export/rows.ts` — `loadExportRows(reportIds, tx?)`: the shared report→receipt query both adapters consume, and the `ExportRow` type.
- `src/lib/export/registry.ts` — the id→adapter registry + `resolveAdapter`/`activeAdapter`.
- `src/lib/export/adapters/sage-intacct.ts` — `SageIntacctAdapter` (wraps the moved sage logic).
- `src/lib/export/adapters/generic-csv.ts` — `GenericCsvAdapter` + `GenericCsvConfig` + field catalog.
- `src/lib/export/presets.ts` — quickbooks/xero/netsuite/custom-csv default configs.
- `src/components/finance/ExportSettingsCard.tsx` — the clean per-target config UI.
- Tests under `tests/unit/` and `tests/db/` per each task.

**Modify (renames + wiring):**
- `prisma/schema.prisma` (2 column renames) + a migration dir.
- `src/lib/sage.ts` (logic moves out; keep thin re-exports if needed) and all `sageCode`/`sageExportedAt` reference sites (enumerated per task).
- `src/lib/settings.ts` (keys), `src/lib/config-io.ts`, `src/lib/config-csv.ts` (bundle).
- `src/app/(app)/finance/sage/**` → `finance/export/**`; `src/app/api/finance/sage/route.ts` → dispatch; `src/components/finance/SageExport.tsx`.
- `docs/configuration.md`, a new `docs/accounting-export.md`.

---

## Task 1: Rename `Category.sageCode` → `glCode` (atomic)

**Files:**
- Modify: `prisma/schema.prisma` (line 296), and every reference: `src/app/(app)/admin/categories/page.tsx`, `src/app/api/admin/config/route.ts`, `src/app/api/admin/categories/route.ts`, `src/app/api/admin/categories/[id]/route.ts`, `src/components/CategoryAdmin.tsx`, `src/lib/config-io.ts`, `src/lib/config-csv.ts`, `src/lib/categories.ts`, `src/lib/sage.ts`, `prisma/seed.ts`.
- Create: `prisma/migrations/<ts>_rename_category_sagecode_glcode/migration.sql`.

**Interfaces:**
- Produces: `Category.glCode` (String?), replacing `sageCode` everywhere. `config-io`/`config-csv` accept the old `sageCode` key on import and map it to `glCode` (back-compat).

- [ ] **Step 1: Schema** — in `prisma/schema.prisma`, rename `sageCode String?` to `glCode String?` (keep the `?`, keep any surrounding comment updated to say "GL/account code used by the accounting export").
- [ ] **Step 2: Migration** — hand-author `migration.sql` (dev DB drift blocks `migrate dev`; follow the newest migration's style):
```sql
ALTER TABLE "Category" RENAME COLUMN "sageCode" TO "glCode";
```
- [ ] **Step 3: Update every reference** — replace `sageCode` with `glCode` in the files above. In `config-csv.ts` (category CSV) and `config-io.ts` (JSON bundle): write `glCode`, but on IMPORT accept a legacy `sageCode` field as a fallback (`row.glCode ?? row.sageCode`) so an old config bundle still imports. In `src/lib/sage.ts` the `ACCT_NO` assignment reads `category.glCode`.
- [ ] **Step 4: Regenerate + build** — `npx prisma generate`; grep to confirm no `sageCode` remains in `src/` (only old migration SQL may keep it): `grep -rn sageCode src/ prisma/schema.prisma` → expect none.
- [ ] **Step 5: Test** — `export PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes, go ahead and reset the test db"; npm run test:db` + `npm test` + `npm run build` + `npm run lint` all green (existing category/config/sage tests now use `glCode`; update their fixtures/assertions to `glCode`).
- [ ] **Step 6: Commit** — `refactor: rename Category.sageCode -> glCode (neutral GL code)`.

---

## Task 2: Rename `ExpenseReport.sageExportedAt` → `exportedAt` (atomic)

**Files:**
- Modify: `prisma/schema.prisma` (line 240) + references: `src/app/(app)/approvals/[id]/page.tsx`, `src/app/(app)/reports/[id]/page.tsx`, `src/app/api/finance/sage/route.ts`, `src/components/RecategorizeControl.tsx`, `src/components/audit/AuditYear.tsx`, `src/components/audit/AuditReportDetail.tsx`, `src/components/finance/PersonView.tsx`, `src/lib/archive.ts`, `src/lib/audit-view.ts`, `src/lib/recategorize.ts`, `src/lib/reassign-entity.ts`, `src/lib/sage.ts`, `src/lib/payments.ts`, `src/lib/person.ts`.
- Create: `prisma/migrations/<ts>_rename_report_exportedat/migration.sql`.

**Interfaces:**
- Produces: `ExpenseReport.exportedAt` (DateTime?), replacing `sageExportedAt`. `sageBillDate`/`sageBillSeq`/`sageBillNo` + the unique index are UNCHANGED (Sage-adapter-owned).

- [ ] **Step 1: Schema** — rename `sageExportedAt DateTime?` → `exportedAt DateTime?` (leave the bill-number columns and `@@unique([sageBillDate, sageBillSeq])` as-is; update the neighboring comment to say the report was exported to the active accounting target).
- [ ] **Step 2: Migration** — `ALTER TABLE "ExpenseReport" RENAME COLUMN "sageExportedAt" TO "exportedAt";`
- [ ] **Step 3: Update every reference** — replace `sageExportedAt` with `exportedAt` across the files above (query filters `{ exportedAt: null }` / `{ exportedAt: { not: null } }`, selects, and UI reads). `payments.ts` `setReportPaid` guard now checks `exportedAt` not null.
- [ ] **Step 4: Regenerate + grep** — `npx prisma generate`; `grep -rn sageExportedAt src/ prisma/schema.prisma` → none.
- [ ] **Step 5: Test** — full db + unit + build + lint green (update fixtures asserting on the old name).
- [ ] **Step 6: Commit** — `refactor: rename ExpenseReport.sageExportedAt -> exportedAt`.

---

## Task 3: De-Sage-ify settings + config bundle + data migration

**Files:**
- Modify: `src/lib/settings.ts`, `src/lib/config-io.ts`, `src/lib/config-csv.ts`.
- Create: `prisma/migrations/<ts>_settings_export_config/migration.sql` (data migration).
- Test: `tests/db/settings-export-migration.test.ts`, `tests/unit/settings.test.ts` (extend).

**Interfaces:**
- Consumes: nothing new.
- Produces: `SETTINGS_KEYS` gains `"activeExportTarget"`, `"exportConfig"` and LOSES `"sageLocationId","sageDeptId","sageTaxDetailTaxable","sageTaxDetailExempt","sageBillNoTemplate"`. `exportConfig` value is a JSON string of `Record<ExportTargetId, object>`. `activeExportTarget` validated ∈ the `ExportTargetId` set. Helpers `getExportConfig(settings): Record<ExportTargetId, any>` and `getActiveTarget(settings): ExportTargetId`.

- [ ] **Step 1: Failing test** `tests/db/settings-export-migration.test.ts`: seed old rows (`appSetting` key `sageBillNoTemplate`="{YYYYMMDD}-{SEQ}-X", `sageTaxDetailTaxable`="ON_TAX", `sageLocationId`="L1", `sageDeptId`="D1"), run the migration SQL, then assert: an `activeExportTarget`="sage-intacct" row exists; an `exportConfig` row whose JSON `["sage-intacct"]` has `billNoTemplate/taxDetailTaxable/locationId/deptId` equal to the old values; the old `sage*` rows are gone.
- [ ] **Step 2: Data migration SQL** — in `migration.sql`, use Postgres to fold the rows (jsonb build from the existing key/value rows) and insert `exportConfig` + `activeExportTarget`, then delete the five `sage*` keys. Example shape:
```sql
INSERT INTO "AppSetting" ("key","value")
SELECT 'exportConfig', jsonb_build_object('sage-intacct', jsonb_strip_nulls(jsonb_build_object(
  'billNoTemplate', (SELECT value FROM "AppSetting" WHERE key='sageBillNoTemplate'),
  'taxDetailTaxable', (SELECT value FROM "AppSetting" WHERE key='sageTaxDetailTaxable'),
  'taxDetailExempt', (SELECT value FROM "AppSetting" WHERE key='sageTaxDetailExempt'),
  'locationId', (SELECT value FROM "AppSetting" WHERE key='sageLocationId'),
  'deptId', (SELECT value FROM "AppSetting" WHERE key='sageDeptId')
)))::text
WHERE EXISTS (SELECT 1 FROM "AppSetting" WHERE key LIKE 'sage%')
ON CONFLICT ("key") DO NOTHING;
INSERT INTO "AppSetting" ("key","value") VALUES ('activeExportTarget','sage-intacct')
ON CONFLICT ("key") DO NOTHING;
DELETE FROM "AppSetting" WHERE key IN ('sageBillNoTemplate','sageTaxDetailTaxable','sageTaxDetailExempt','sageLocationId','sageDeptId');
```
- [ ] **Step 3: settings.ts** — remove the five sage keys from `SETTINGS_KEYS` and their validators (`SAGE_TAX_DETAIL_KEYS`, the bill-no template validator move to the adapter's config-schema validation in Task 5/6). Add `activeExportTarget` (validate ∈ `["sage-intacct","quickbooks","xero","netsuite","custom-csv"]`) and `exportConfig` (validate: parses as JSON; keys ⊆ the target set). Add `getExportConfig`/`getActiveTarget` helpers.
- [ ] **Step 4: config-io.ts / config-csv.ts** — the config BUNDLE (Spec A) now carries `activeExportTarget` + `exportConfig` instead of the flat `sage*` settings; bump the bundle version. On import, if a legacy bundle has the old `sage*` settings, map them into `exportConfig["sage-intacct"]`. Category CSV already handled in Task 1 (`glCode`).
- [ ] **Step 5: Run** the migration test + settings tests + full suite + build + lint → green.
- [ ] **Step 6: Commit** — `feat: de-Sage-ify export settings (activeExportTarget + exportConfig) with data migration`.

---

## Task 4: `ExportAdapter` interface + shared row loader + registry skeleton

**Files:**
- Create: `src/lib/export/adapter.ts`, `src/lib/export/rows.ts`, `src/lib/export/registry.ts`.
- Test: `tests/db/export-rows.test.ts`.

**Interfaces:**
- Produces:
```ts
// adapter.ts
export type ExportTargetId = "sage-intacct" | "quickbooks" | "xero" | "netsuite" | "custom-csv";
export interface ExportResult { filename: string; mimeType: string; content: string; }
export interface ExportContext { settings: Settings; config: unknown; } // config = exportConfig[thisTarget]
export interface ExportConfigField { key: string; label: string; type: "text" | "select" | "columns" | "toggle" | "number"; options?: {value:string;label:string}[]; help?: string; }
export interface ExportAdapter {
  id: ExportTargetId; label: string;
  build(reportIds: string[], ctx: ExportContext): Promise<ExportResult>;
  configSchema: ExportConfigField[];
  validateConfig(config: unknown): void;   // throws on bad config (used by settings write)
}
// rows.ts
export interface ExportRow { /* one joined report+receipt row */
  reportId: string; reportName: string; reportTotalCad: number; exportedAt: Date | null; billNo: string | null;
  date: Date; merchant: string | null; glCode: string | null; category: string | null;
  amount: number; currency: string; cadAmount: number; taxCad: number; reclaimableCad: number;
  jurisdiction: string | null; entityCode: string; department: string | null; owner: string;
  reason: string | null;
}
export function loadExportRows(reportIds: string[], tx?): Promise<ExportRow[]>;
```
- `loadExportRows` queries APPROVED reports by id with their receipts (entity.code, category.glCode, owner.displayName + department.code, tax rows), producing one `ExportRow` per receipt (adapters group as needed). Reuse the joins from `sage.ts`'s current query and `finance.ts` helpers (`receiptCadAmount`, `receiptTaxCadTotal`).

- [ ] **Step 1: Failing test** — `loadExportRows([reportId])` for a seeded approved report with one receipt returns one row with the expected `glCode`, `cadAmount`, `taxCad`, `entityCode`, `owner`.
- [ ] **Step 2–4:** implement the types + `loadExportRows` + an empty `registry.ts` (`const REGISTRY: Record<ExportTargetId, ExportAdapter> = {} as any` to be filled in Tasks 5–7; export `resolveAdapter(id)` and `activeAdapter(settings)` reading `getActiveTarget`). Test green.
- [ ] **Step 5: Commit** — `feat: ExportAdapter interface + shared export-row loader + registry`.

---

## Task 5: `SageIntacctAdapter` (byte-identical)

**Files:**
- Create: `src/lib/export/adapters/sage-intacct.ts`; Test: `tests/db/sage-adapter-golden.test.ts` (+ move existing sage tests).
- Modify: `src/lib/sage.ts` (keep `renderBillNoTemplate`, `SAGE_HEADER`, `DEFAULT_BILL_NO_TEMPLATE`, the BILL_NO assignment; `buildSageExport` now called by the adapter), `src/lib/export/registry.ts`.

**Interfaces:**
- Consumes: `ExportAdapter`, `loadExportRows` or sage.ts's own query, `getExportConfig`.
- Produces: `sageIntacctAdapter: ExportAdapter` registered under `"sage-intacct"`. Reads its config from `ctx.config` (billNoTemplate/taxDetailTaxable/taxDetailExempt/locationId/deptId) rather than top-level settings; reads `category.glCode` for ACCT_NO.

- [ ] **Step 1: Golden-file test** — seed the fixed report set the current sage tests use; capture today's `buildSageExport` output as `tests/fixtures/sage-golden.csv`; assert `sageIntacctAdapter.build(reportIds, ctx).content` byte-equals it. Also keep the existing BILL_NO/dimension/tax db tests, retargeted at the adapter.
- [ ] **Step 2–4:** implement the adapter wrapping the existing logic; change the two reads (glCode; config from `ctx.config`), leaving byte output identical. `configSchema` describes the five Sage fields; `validateConfig` runs the bill-no template validator (moved from settings.ts) + trims.
- [ ] **Step 5:** golden + existing sage db tests + build green.
- [ ] **Step 6: Commit** — `feat: SageIntacctAdapter (byte-identical) behind the export interface`.

---

## Task 6: `GenericCsvAdapter` (config-driven) + field catalog

**Files:**
- Create: `src/lib/export/adapters/generic-csv.ts`; Test: `tests/unit/generic-csv-adapter.test.ts`.
- Modify: `src/lib/export/registry.ts`.

**Interfaces:**
- Produces: `GenericCsvConfig` = `{ columns: {field: FieldId; header: string}[]; grouping: "per-receipt"|"per-report"; dateFormat: "iso"|"us"|"eu"; decimalPlaces: number; delimiter: ","|";"|"\t"; includeHeader: boolean; filenameTemplate: string }`; a `FIELD_CATALOG: Record<FieldId, (row: ExportRow) => string>`; `genericCsvAdapter: ExportAdapter` registered under `quickbooks`/`xero`/`netsuite`/`custom-csv` (all four ids map to it, config from `ctx.config`).

- [ ] **Step 1: Failing unit tests** (pure builder — pass rows + config, assert CSV string): column order & headers honored; `per-report` grouping sums receipts into one row (cadAmount summed, per-report fields); `dateFormat`/`decimalPlaces`/`delimiter`/`includeHeader` honored; `filenameTemplate` renders `{YYYYMMDD}`; `billNo` blank. Use `toCsv` from `src/lib/csv.ts` where it fits, else a small local join respecting the delimiter.
- [ ] **Step 2–4:** implement `FIELD_CATALOG` projections over `ExportRow` (date via format, numbers via `decimalPlaces`, etc.), the builder, and `build()` (loads rows, projects, marks `exportedAt` in a tx — no BILL_NO). `validateConfig` checks columns non-empty & fields ∈ catalog & enum fields valid.
- [ ] **Step 5:** unit tests + build green.
- [ ] **Step 6: Commit** — `feat: GenericCsvAdapter — config-driven CSV export`.

---

## Task 7: Presets (QuickBooks / Xero / NetSuite / custom)

**Files:**
- Create: `src/lib/export/presets.ts`; Test: `tests/unit/export-presets.test.ts`.

**Interfaces:**
- Produces: `PRESETS: Record<"quickbooks"|"xero"|"netsuite"|"custom-csv", GenericCsvConfig>` — sensible starting column layouts with generic headers (e.g. QuickBooks: Date, Vendor(merchant), Account(glCode), Amount, Memo(reason), Currency; Xero/NetSuite analogous, per-report or per-receipt as fits). `custom-csv` = a minimal default (date, merchant, glCode, cadAmount). `defaultConfigFor(id)` returns the preset (used when `exportConfig[id]` is unset).

- [ ] **Step 1: Tests** — each preset: valid per `genericCsvAdapter.validateConfig`; produces the expected header row + a representative data row for a seeded row set.
- [ ] **Step 2–4:** author the four configs (generic headers ONLY — no client data; documented as starting points). Wire `activeAdapter`/route to fall back to `defaultConfigFor(id)` when the saved config is absent.
- [ ] **Step 5:** tests + `no-client-data` (`npm test`) green.
- [ ] **Step 6: Commit** — `feat: QuickBooks/Xero/NetSuite CSV presets + custom default`.

---

## Task 8: Export dispatch route (active adapter)

**Files:**
- Modify/rename: `src/app/api/finance/sage/route.ts` → generalize to build via the active adapter (keep the GET list endpoints; the download POST dispatches). Keep a thin back-compat handler at the old path or 308 to the new one.
- Test: `tests/db/export-dispatch.test.ts`.

**Interfaces:**
- Consumes: `activeAdapter(settings)`, `resolveAdapter`, `loadExportRows`.
- Produces: `POST` builds via the active target and streams `ExportResult` (Content-Disposition filename, mimeType). Exportable list = APPROVED + `exportedAt: null`; exported list = `exportedAt` set (+ Paid).

- [ ] **Step 1: Failing test** — with `activeExportTarget="custom-csv"`, POST the exportable report ids → response is the generic CSV (headers from the preset); the reports become `exportedAt`-set. With `activeExportTarget="sage-intacct"` → the Sage CSV (golden). FINANCE/ADMIN gated (403 for EMPLOYEE); origin check enforced.
- [ ] **Step 2–4:** implement dispatch (`requireRoleOr403("FINANCE","ADMIN")` + `assertSameOrigin`), resolve adapter, build, stream; surface adapter error messages (missing glCode, unconfigured tax detail) as 4xx.
- [ ] **Step 5:** route db tests + build green.
- [ ] **Step 6: Commit** — `feat: accounting-export dispatch route (active adapter)`.

---

## Task 9: `/finance/export` page (target selector + lists)

**Files:**
- Rename: `src/app/(app)/finance/sage/page.tsx` → `src/app/(app)/finance/export/page.tsx` (add a redirect from `/finance/sage`); Modify: `src/components/finance/SageExport.tsx` → `ExportView.tsx`.
- Test: build + a render check if jsdom infra exists (else build + manual).

**Interfaces:**
- Consumes: the dispatch route + `activeAdapter`. Produces: a page showing the active target (with a selector to change it, persisted via the settings route), the exportable/exported report tables (now on `exportedAt`), and a Download button hitting Task 8.

- [ ] **Steps:** rename page + component; add the target selector (writes `activeExportTarget` through the existing admin settings route, FINANCE-permitted); wire Download to the dispatch route; keep the Paid column on the exported list. Update the finance nav link label ("Sage export" → "Export"). Build + lint green; `/finance/sage` redirects.
- [ ] **Commit** — `feat: /finance/export page with accounting-target selector`.

---

## Task 10: Clean export settings UI (`ExportSettingsCard`)

**Files:**
- Create: `src/components/finance/ExportSettingsCard.tsx` (replaces `SageExportSettingsCard.tsx`); Modify: the settings page that renders it.
- Test: build + a light render/interaction check if infra exists.

**Interfaces:**
- Consumes: the active adapter's `configSchema`, `getExportConfig`, the admin settings write route. Produces: a per-target config panel driven by `configSchema`.

- [ ] **Design bar (binding):** a clean, grouped layout — a target header, a short description of the target, then the config controls in labelled groups with sensible spacing; the CSV column mapper is a tidy add/remove/reorder list (field select + header input per row) with the format controls (grouping, date, decimals, delimiter, header toggle) in a compact secondary group and a preset picker that loads `defaultConfigFor(id)`. Reuse the app's existing input/button/token styles; NO raw ungrouped field wall. This is explicitly a redesign of the earlier ugly card.
- [ ] **Steps:** build the card from `configSchema` (render field types text/select/toggle/number/columns); Sage renders its five fields grouped; CSV targets render the column mapper + format group + preset picker; Save writes `exportConfig[activeTarget]` (validated by the adapter) via the settings route. Build + lint green; `no-client-data` green.
- [ ] **Commit** — `feat: clean per-target export settings UI`.

---

## Task 11: Docs + Admin→Configuration glCode surface

**Files:**
- Modify: `src/app/(app)/admin` config surface (label `sageCode`→`glCode`/"GL code" — mostly done in Task 1; verify the Admin→Configuration page shows it), `docs/configuration.md`; Create: `docs/accounting-export.md`.

- [ ] **Steps:** write `docs/accounting-export.md` — the adapter model, choosing a target, the Sage fields, the CSV column mapper + presets (documented as starting points, not certified formats), and how exported/Paid work. Update `docs/configuration.md` for `glCode` + `exportConfig`/`activeExportTarget` in the bundle. GENERIC examples only. `npm test` (no-client-data) green.
- [ ] **Commit** — `docs: accounting-export guide + glCode/exportConfig config docs`.

---

## Self-Review notes (author)

- **Spec coverage:** §1 interface/registry → T4; §2 Sage adapter → T5; §3 generic CSV + presets → T6/T7; §4 config model + migration → T1 (glCode) + T2 (exportedAt) + T3 (settings/exportConfig + data migration) + T3 (config bundle); §5 finance UI → T9 (page) + T10 (clean settings) + T11 (admin surface); §6 dispatch/exported-state → T8; §7 testing folded per task; §8 out-of-scope respected. ✅
- **Atomicity of renames:** T1 and T2 each rename schema + ALL refs + migration in one commit so the build never sits broken; grep gates confirm zero stragglers. ✅
- **Sage byte-identical:** T5 golden-file test is the guard; the only reads that change are glCode + config source. ✅
- **Clean UI:** T10 carries an explicit binding design bar (the "not ugly" constraint). ✅
- **No placeholders:** interfaces/types/migration SQL/config shapes given; mechanical rename tasks list every file. ✅
- **Type consistency:** `ExportTargetId`, `ExportRow`, `GenericCsvConfig`, `ExportAdapter`, `getActiveTarget`/`getExportConfig` used consistently T4→T10. ✅
- **Ordering risk:** T3 removes the sage settings keys that T5's Sage adapter needs — but T5 reads them from `exportConfig` (produced by T3), so T3 must precede T5 (it does). Carry note. ✅
