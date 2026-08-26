import { describe, it, expect, afterAll, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { PrismaClient, ReportStatus } from "@prisma/client";

const db = new PrismaClient();
afterAll(async () => {
  // The last test in this file leaves exportConfig/activeExportTarget rows behind (only
  // beforeEach cleans, before each test in THIS file) — without this, whichever db test file
  // runs next (vitest's sequencer order isn't stably alphabetical) inherits stale rows and a
  // test asserting a fresh Settings row (e.g. admin-categories.test.ts's "returns null for
  // unset keys") fails on unrelated cross-file pollution.
  await db.appSetting.deleteMany({ where: { key: { in: [...LEGACY_SAGE_KEYS, "exportConfig", "activeExportTarget"] } } });
  await db.$disconnect();
});

// Task 3 (Spec E "pluggable accounting exports"): reads and replays the ACTUAL hand-authored
// migration.sql (not a duplicated copy of its statements) — `prisma db push --force-reset`
// (the db test suite's global setup, tests/db/setup.ts) diffs schema.prisma directly and never
// replays migration SQL, so this test is what proves the migration file itself is correct.
const MIGRATION_SQL_PATH = path.join(
  __dirname,
  "..",
  "..",
  "prisma",
  "migrations",
  "20260823200000_settings_export_config",
  "migration.sql"
);

async function runMigrationSql(): Promise<void> {
  const sql = fs.readFileSync(MIGRATION_SQL_PATH, "utf-8");
  // Strip full-line comments, then split on statement-terminating semicolons — the file has no
  // semicolons inside string/jsonb literals, so a plain split is safe here.
  const withoutComments = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  const statements = withoutComments
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const statement of statements) {
    await db.$executeRawUnsafe(statement);
  }
}

const LEGACY_SAGE_KEYS = ["sageBillNoTemplate", "sageTaxDetailTaxable", "sageTaxDetailExempt", "sageLocationId", "sageDeptId"];

beforeEach(async () => {
  await db.appSetting.deleteMany({ where: { key: { in: [...LEGACY_SAGE_KEYS, "exportConfig", "activeExportTarget"] } } });
});

describe("settings_export_config data migration", () => {
  it("folds the legacy sage* AppSetting rows into exportConfig['sage-intacct'] + activeExportTarget, then deletes the old rows", async () => {
    await db.appSetting.createMany({
      data: [
        { key: "sageBillNoTemplate", value: "{YYYYMMDD}-{SEQ}-X" },
        { key: "sageTaxDetailTaxable", value: "ON_TAX" },
        { key: "sageLocationId", value: "L1" },
        { key: "sageDeptId", value: "D1" },
        // sageTaxDetailExempt deliberately left unseeded — jsonb_strip_nulls must omit it,
        // not carry it forward as a JSON null.
      ],
    });

    await runMigrationSql();

    const active = await db.appSetting.findUnique({ where: { key: "activeExportTarget" } });
    expect(active?.value).toBe("sage-intacct");

    const exportConfigRow = await db.appSetting.findUniqueOrThrow({ where: { key: "exportConfig" } });
    const parsed = JSON.parse(exportConfigRow.value);
    expect(parsed["sage-intacct"]).toEqual({
      billNoTemplate: "{YYYYMMDD}-{SEQ}-X",
      taxDetailTaxable: "ON_TAX",
      locationId: "L1",
      deptId: "D1",
    });

    const oldRows = await db.appSetting.findMany({ where: { key: { in: LEGACY_SAGE_KEYS } } });
    expect(oldRows).toHaveLength(0);
  });

  it("is a no-op on exportConfig when no legacy sage* rows exist (WHERE EXISTS guard), but still seeds activeExportTarget", async () => {
    await runMigrationSql();

    const exportConfigRow = await db.appSetting.findUnique({ where: { key: "exportConfig" } });
    expect(exportConfigRow).toBeNull();

    const active = await db.appSetting.findUnique({ where: { key: "activeExportTarget" } });
    expect(active?.value).toBe("sage-intacct");
  });

  it("is safe to replay (ON CONFLICT DO NOTHING) without clobbering values written since the first run", async () => {
    await db.appSetting.createMany({ data: [{ key: "sageTaxDetailTaxable", value: "FIRST_RUN" }] });
    await runMigrationSql();

    // Simulate finance customizing the folded config after the first migration ran.
    await db.appSetting.update({ where: { key: "exportConfig" }, data: { value: JSON.stringify({ "sage-intacct": { taxDetailTaxable: "CUSTOMIZED" } }) } });
    await db.appSetting.update({ where: { key: "activeExportTarget" }, data: { value: "quickbooks" } });

    await runMigrationSql(); // replay — must not touch either row (both already exist)

    const exportConfigRow = await db.appSetting.findUniqueOrThrow({ where: { key: "exportConfig" } });
    expect(JSON.parse(exportConfigRow.value)["sage-intacct"].taxDetailTaxable).toBe("CUSTOMIZED");
    const active = await db.appSetting.findUniqueOrThrow({ where: { key: "activeExportTarget" } });
    expect(active.value).toBe("quickbooks");
  });

  it("does not touch unrelated tables — a report already exported before the migration stays exported, unchanged", async () => {
    const owner = await db.user.create({
      data: { email: `settings-migration-${Date.now()}-${Math.random()}@migration.test`, displayName: "Migration Owner" },
    });
    const exportedAt = new Date("2031-01-01T00:00:00.000Z");
    const report = await db.expenseReport.create({
      data: { name: `Pre-migration report ${Math.random()}`, ownerId: owner.id, status: ReportStatus.APPROVED, exportedAt },
    });

    await db.appSetting.createMany({ data: [{ key: "sageTaxDetailTaxable", value: "ON_TAX" }] });
    await runMigrationSql();

    const after = await db.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(after.exportedAt?.getTime()).toBe(exportedAt.getTime());
  });
});
