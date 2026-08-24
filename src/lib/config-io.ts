import { z } from "zod";
import { db } from "@/lib/db";
import { getSettings, setSettingTx, type SettingKey } from "@/lib/settings";

export const CONFIG_SCHEMA_VERSION = 1;

// bundle-section field -> AppSetting key
export const SETTING_MAP: Record<string, Record<string, SettingKey>> = {
  general:  { homeCurrency: "homeCurrency", qcRegistered: "qcRegistered" },
  sage:     { locationId: "sageLocationId", deptId: "sageDeptId", taxDetailTaxable: "sageTaxDetailTaxable", taxDetailExempt: "sageTaxDetailExempt", billNoTemplate: "sageBillNoTemplate" },
  rules:    { autoApproveThresholdCad: "autoApproveThresholdCad", escalationDays: "escalationDays", dualApproveThresholdCad: "dualApproveThresholdCad" },
  branding: { primary: "brandPrimary", primaryForeground: "brandPrimaryForeground", accent: "brandAccent", surface: "brandSurface" },
};

const strOrEmpty = z.string().default("");
// Shared category element shape — reused standalone by importCategories (categories-only CSV
// import path) so that path validates with the exact same rules as the categories section of
// a full config bundle, without duplicating the shape.
// Accepts a legacy `sageCode` key as a fallback for `glCode` on import (back-compat for an
// older config bundle exported before the sageCode -> glCode rename) via .transform below;
// export always emits `glCode` only (see exportConfig).
const categoryElementSchema = z
  .object({ name: z.string().min(1), description: z.string(), glCode: z.string().nullable().optional(), sageCode: z.string().nullable().optional(), active: z.boolean() })
  .transform(({ sageCode, ...rest }) => ({ ...rest, glCode: rest.glCode ?? sageCode ?? null }));
export const configBundleSchema = z.object({
  schemaVersion: z.literal(CONFIG_SCHEMA_VERSION),
  general:  z.object({ homeCurrency: strOrEmpty, qcRegistered: strOrEmpty }),
  sage:     z.object({ locationId: strOrEmpty, deptId: strOrEmpty, taxDetailTaxable: strOrEmpty, taxDetailExempt: strOrEmpty, billNoTemplate: strOrEmpty }),
  rules:    z.object({ autoApproveThresholdCad: strOrEmpty, escalationDays: strOrEmpty, dualApproveThresholdCad: strOrEmpty }),
  branding: z.object({ primary: strOrEmpty, primaryForeground: strOrEmpty, accent: strOrEmpty, surface: strOrEmpty }),
  entities:    z.array(z.object({ code: z.string().min(1), name: z.string().min(1), isDefault: z.boolean(), active: z.boolean() })),
  departments: z.array(z.object({ code: z.string().min(1), name: z.string().min(1), active: z.boolean() })),
  categories:  z.array(categoryElementSchema),
}).strict();
export type ConfigBundle = z.infer<typeof configBundleSchema>;

export async function exportConfig(): Promise<ConfigBundle> {
  const settings = await getSettings();
  const section = (m: Record<string, SettingKey>) =>
    Object.fromEntries(Object.entries(m).map(([f, k]) => [f, settings[k] ?? ""]));
  const [entities, departments, categories] = await Promise.all([
    db.entity.findMany({ orderBy: { code: "asc" } }),
    db.department.findMany({ orderBy: { code: "asc" } }),
    db.category.findMany({ orderBy: { name: "asc" } }),
  ]);
  return configBundleSchema.parse({
    schemaVersion: CONFIG_SCHEMA_VERSION,
    general: section(SETTING_MAP.general), sage: section(SETTING_MAP.sage),
    rules: section(SETTING_MAP.rules), branding: section(SETTING_MAP.branding),
    entities: entities.map((e) => ({ code: e.code, name: e.name, isDefault: e.isDefault, active: e.active })),
    departments: departments.map((d) => ({ code: d.code, name: d.name, active: d.active })),
    categories: categories.map((c) => ({ name: c.name, description: c.description, glCode: c.glCode, active: c.active })),
  });
}

// Validates a whole config bundle, then upserts it in ONE transaction — additive only (never
// deletes a row not present in the bundle): entities upsert by code, departments by code,
// categories by name. Throws a readable Error and applies NOTHING to the db on any
// validation/guard failure (schema, exactly-one-default, or a per-setting guard like
// sageBillNoTemplate's {SEQ} requirement — the latter fails inside the transaction, which rolls
// back everything already written earlier in the same call).
export async function importConfig(
  actorId: string,
  raw: unknown
): Promise<{ entities: number; departments: number; categories: number; settings: number }> {
  const parsed = configBundleSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`invalid config bundle: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  const b = parsed.data;
  const defaultEntities = b.entities.filter((e) => e.isDefault);
  if (defaultEntities.length !== 1) {
    throw new Error(`invalid config bundle: exactly one entity must be the default (found ${defaultEntities.length} marked isDefault)`);
  }
  const defaultEntityCode = defaultEntities[0].code;

  // Flatten the bundle's settings sections into a key/value list up front. "" is
  // exportConfig's null-sentinel for every setting (see SETTING_MAP) — skip it here rather
  // than writing it through setSettingTx, which rejects "" outright for every non-clearable
  // key in this bundle (homeCurrency, the two sage tax-detail keys, sageBillNoTemplate, the
  // four brand colors). Without this skip, round-tripping an export that has any unset
  // setting would throw on import.
  const settingWrites: { key: SettingKey; value: string }[] = [];
  for (const [sectionName, map] of Object.entries(SETTING_MAP)) {
    const sec = (b as unknown as Record<string, Record<string, string>>)[sectionName];
    for (const [field, key] of Object.entries(map)) {
      const value = sec[field] ?? "";
      if (value !== "") settingWrites.push({ key, value });
    }
  }

  // Explicit, generous transaction options: Prisma's interactive-transaction default (5s
  // timeout / 2s maxWait) is sized for typical request-scoped writes, not a chart-of-accounts
  // import that could upsert hundreds of categories/entities/departments in one go — give it
  // real headroom so a large real-world import doesn't spuriously fail mid-transaction.
  return db.$transaction(async (tx) => {
    // Entity(isDefault) has a partial unique index (Entity_isDefault_key, WHERE isDefault =
    // true — see the sage_dimensions migration and tests/db/setup.ts). Writing each bundle
    // entity's isDefault value directly, in array order, would throw a unique-constraint
    // error the instant the new default's row is written while the OLD default (a different
    // entity — possibly one not even in this bundle) still has isDefault: true in the db. So:
    // upsert every entity with isDefault forced false FIRST, then clear whatever entity
    // currently holds isDefault true (covers a prior default outside this bundle too), THEN
    // set the single bundle-default entity's isDefault true LAST. Same ordering precedent as
    // updateEntity's atomic flip in src/lib/dimensions.ts.
    for (const e of b.entities) {
      await tx.entity.upsert({
        where: { code: e.code },
        create: { code: e.code, name: e.name, isDefault: false, active: e.active },
        update: { name: e.name, isDefault: false, active: e.active },
      });
    }
    await tx.entity.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
    await tx.entity.update({ where: { code: defaultEntityCode }, data: { isDefault: true } });

    for (const d of b.departments) {
      await tx.department.upsert({
        where: { code: d.code },
        create: { code: d.code, name: d.name, active: d.active },
        update: { name: d.name, active: d.active },
      });
    }
    for (const c of b.categories) {
      await tx.category.upsert({
        where: { name: c.name },
        create: { name: c.name, description: c.description, glCode: c.glCode, active: c.active },
        update: { description: c.description, glCode: c.glCode, active: c.active },
      });
    }
    for (const s of settingWrites) await setSettingTx(tx, actorId, s.key, s.value);

    return {
      entities: b.entities.length,
      departments: b.departments.length,
      categories: b.categories.length,
      settings: settingWrites.length,
    };
  }, { timeout: 30000, maxWait: 10000 });
}

// Categories-only import (the categories-CSV upload path, distinct from the full-bundle
// importConfig above): touches ONLY the Category table, in ONE transaction, and writes ONE
// audit row for the whole call. Deliberately does NOT go through importConfig with the other
// bundle sections re-submitted unchanged — that would re-run setSettingTx per setting (one
// settings.update audit row EACH, even when the value is identical) and re-touch every
// Entity/Department row (bumping updatedAt, re-running the default-entity flip), which is
// unrelated write/audit-log churn for what is meant to be a routine "upload the
// chart-of-accounts CSV" action.
export async function importCategories(
  actorId: string,
  categories: unknown
): Promise<{ categories: number }> {
  const parsed = z.array(categoryElementSchema).safeParse(categories);
  if (!parsed.success) {
    throw new Error(`invalid categories: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  const rows = parsed.data;

  return db.$transaction(async (tx) => {
    for (const c of rows) {
      await tx.category.upsert({
        where: { name: c.name },
        create: { name: c.name, description: c.description, glCode: c.glCode, active: c.active },
        update: { description: c.description, glCode: c.glCode, active: c.active },
      });
    }
    await tx.auditLog.create({
      data: { actorId, action: "config.imported", targetType: "Config", targetId: "config", detail: { format: "csv", categories: rows.length } },
    });
    return { categories: rows.length };
  });
}
