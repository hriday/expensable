# Configuration: first boot, provisioning, and backup

This document covers the app's *provisionable configuration* — the
categories, entities, departments, and settings an operator sets up
after a fresh install — and the tools for exporting/importing it in
bulk. For server setup (Docker, TLS, Postgres, backups) see the
[deploy runbook](./deploy/runbook.md); this page picks up once the
stack is running and an admin can log in.

## 1. First-boot state

A freshly seeded database is deliberately generic and near-empty:

- **One entity**: `Default` (code `DEFAULT`), marked as the default
  entity every new receipt lands on until you change it.
- **No departments.**
- **No categories.**
- `homeCurrency` defaults to `USD`.

Nothing about a real organization's chart of accounts, cost centers,
or entity list ships in the code or the database seed. An operator is
expected to provision all of that after first login, either by hand in
the admin UI or in bulk using the tools in this document.

## 2. Provisioning in bulk: Admin → Configuration

**Admin → Configuration** (ADMIN role required) exports and imports
the app's full provisionable configuration as one JSON bundle, and
offers a categories-only CSV round trip for finance teams who'd rather
maintain a chart of accounts in a spreadsheet.

The JSON bundle covers:

- **Categories** — name, description, GL code (`Category.glCode`), active
  flag.
- **Entities** — Sage `LOCATION_ID`-style code, name, which one is the
  default, active flag.
- **Departments** — Sage `DEPT_ID`-style code, name, active flag.
- **Home currency.**
- **Export settings** (`exportSettings`) — which accounting target is
  active (`activeExportTarget`) and that target's own configuration
  (`exportConfig`, a JSON blob keyed by target id — for Sage Intacct:
  location/department defaults, taxable and tax-exempt tax-detail codes,
  and the export-day `BILL_NO` sequence template; for a CSV target: its
  column mapping and format controls). See
  [`docs/accounting-export.md`](./accounting-export.md) for the full
  reference — accounting export is a pluggable adapter model, not
  Sage-only.
- **Approval-rule thresholds** — auto-approve threshold, escalation
  days, dual-approval threshold.
- **Brand colors** — primary, primary-foreground, accent, surface.

### Actions on the page

| Action | What it does |
| --- | --- |
| **Export configuration (JSON)** | Downloads the full bundle above as `config-export-<date>.json`. Use it to back up an instance's configuration, or to carry it into a new instance. |
| **Import configuration (JSON)** | Uploads a bundle in the same shape (an earlier export, or hand-written) and upserts it into the database. |
| **Export categories (CSV)** | Downloads just the categories chart-of-accounts as `categories-<date>.csv` (columns: `name`, `description`, `glCode`, `active`), for editing in a spreadsheet. |
| **Import categories (CSV)** | Uploads a CSV in that same shape and upserts categories. Touches only categories — entities, departments, and settings are left unchanged. |

### Example: category CSV

```csv
name,description,glCode,active
Meals,Meals and entertainment,6100,true
Travel,"Flights, hotels, ground transport",6200,true
Office Supplies,General office supplies,6300,true
```

(A CSV or JSON bundle exported before the `sageCode` → `glCode` rename
still imports cleanly — a legacy `sageCode` column/key is accepted as a
fallback for `glCode` on import; a fresh export always emits `glCode`
only.)

### Example: config bundle (abridged)

```json
{
  "schemaVersion": 2,
  "general": { "homeCurrency": "USD", "qcRegistered": "" },
  "exportSettings": {
    "activeExportTarget": "sage-intacct",
    "exportConfig": "{\"sage-intacct\":{\"locationId\":\"100\",\"deptId\":\"10\",\"taxDetailTaxable\":\"GST-TAXABLE\",\"taxDetailExempt\":\"GST-EXEMPT\",\"billNoTemplate\":\"{YYYYMMDD}-{SEQ}-EXP\"}}"
  },
  "rules": {
    "autoApproveThresholdCad": "50",
    "escalationDays": "3",
    "dualApproveThresholdCad": "1000"
  },
  "branding": {
    "primary": "#1d4ed8",
    "primaryForeground": "#ffffff",
    "accent": "#f59e0b",
    "surface": "#f8fafc"
  },
  "entities": [
    { "code": "HQ", "name": "Head Office", "isDefault": true, "active": true },
    { "code": "WEST", "name": "West Region", "isDefault": false, "active": true }
  ],
  "departments": [
    { "code": "10", "name": "Finance", "active": true },
    { "code": "20", "name": "Sales", "active": true }
  ],
  "categories": [
    { "name": "Meals", "description": "Meals and entertainment", "glCode": "6100", "active": true },
    { "name": "Travel", "description": "Flights, hotels, ground transport", "glCode": "6200", "active": true }
  ]
}
```

`exportConfig` is stored as a JSON **string** (it's a raw `AppSetting`
value under the hood), keyed by export target id — the example above
configures Sage Intacct only; a CSV target's slice would instead carry its
`columns`/`grouping`/`dateFormat`/etc. (see
[`docs/accounting-export.md`](./accounting-export.md) Section 5). A
`schemaVersion: 1` bundle (the old flat `sage` section, from before this
target-neutral shape) still imports cleanly — it's upgraded to the current
shape in memory before validation.

## 3. Import semantics

Both import actions share the same rules:

- **ADMIN-only.** Every request is gated on the `ADMIN` role and is
  rejected by the standard same-origin check before anything else
  runs.
- **Additive (upsert by natural key), never deletes.** Categories
  upsert by `name`; entities and departments upsert by their code
  (the Sage `LOCATION_ID`/`DEPT_ID`-style dimension code). A row already
  in the database that isn't present in the
  bundle/CSV is left alone — importing is for adding and updating, not
  pruning.
- **Whole-bundle validation, all-or-nothing.** The full JSON bundle is
  schema-validated (including business rules such as "exactly one
  entity may be marked as the default") *before* any write happens,
  and applied in a single database transaction. If anything in the
  bundle is invalid, nothing is written — you get an error back
  describing what's wrong, and the database is left exactly as it was.
  The categories CSV import validates and applies the same way, scoped
  to the `Category` table only.
- **Audited.** Every export and import writes an audit log entry
  (`config.exported` / `config.imported`) recording who did it, when,
  and a summary of what was affected (row counts per section).

## 4. Client-specific deployments

This is a single-tenant app: each deployment runs its own stack with
its own database, so nothing about any one organization's category
list, entities, departments, or branding lives in this repository.

For a deployment prepared ahead of time for a specific client (e.g.
"Acme Inc"), keep that organization's configuration as a private,
*not committed* `config.json` file alongside your deployment notes for
that client — outside this repository, the same way you'd keep a
filled-in `.env`. At setup time, after the stack is up and an admin
account exists, log in as that admin and use **Admin → Configuration**
→ **Import configuration (JSON)** to load it in one step, instead of
re-entering entities, departments, categories, and settings by hand.

## 5. Day-to-day, one-off edits

The bulk import/export tools above are for provisioning a new instance
or making sweeping changes. For small day-to-day edits, use the
regular admin pages instead — they take effect immediately and don't
require building a JSON bundle or CSV:

- **Admin → Categories** — add/rename/deactivate individual categories.
- **Admin → Sage dimensions** — add/rename/deactivate individual
  entities and departments, and change which entity is the default.
- **Admin → Settings** — home currency, approval thresholds.
- **Finance → Export settings** (`/finance/rules`) and **Admin → Sage
  dimensions** (`/admin/dimensions`) — the active accounting export
  target's configuration (see
  [`docs/accounting-export.md`](./accounting-export.md)).
- **Admin → Branding** — brand colors.

Exporting the JSON bundle afterwards is a convenient way to capture a
snapshot of whatever state those pages produced.
