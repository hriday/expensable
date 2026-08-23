import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, Role } from "@prisma/client";
import { setSetting } from "@/lib/settings";
import { exportConfig, importConfig, CONFIG_SCHEMA_VERSION, type ConfigBundle } from "@/lib/config-io";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

function uniqueCode(prefix: string): string {
  return `${prefix}${Math.floor(Math.random() * 1_000_000)}`;
}

async function mkUser(tag: string) {
  return db.user.create({
    data: { entraOid: `cfgio-${tag}-${Math.random()}`, email: `${tag}-${Date.now()}-${Math.random()}@cfgio.test`, displayName: tag, role: Role.ADMIN },
  });
}

describe("importConfig", () => {
  it("round-trips: divergent db state is restored to exactly match an exported bundle, including unset (\"\") settings", async () => {
    const admin = await mkUser("rt1");

    const entityCode = uniqueCode("ENT");
    const entity = await db.entity.create({ data: { code: entityCode, name: `RT Entity ${entityCode}`, isDefault: false, active: true } });

    const deptCode = uniqueCode("DEP");
    await db.department.create({ data: { code: deptCode, name: `RT Dept ${deptCode}`, active: true } });

    const categoryName = `RT Category ${uniqueCode("CAT")}`;
    await db.category.create({ data: { name: categoryName, description: "round-trip test category", sageCode: "SAGE-RT", active: true } });

    // homeCurrency is a global, non-clearable singleton key — set it so the bundle captures a
    // real (non-"") value for at least one setting.
    await setSetting(admin.id, "homeCurrency", "USD");
    // dualApproveThresholdCad is a clearable key — force it to unset/null so the bundle
    // captures "" for it (exportConfig maps null -> "" for every setting), exercising the
    // "importConfig must skip '' settings, not throw and not corrupt state" requirement.
    await setSetting(admin.id, "dualApproveThresholdCad", "");

    const before = await exportConfig();
    expect(before.schemaVersion).toBe(CONFIG_SCHEMA_VERSION);
    expect(before.general.homeCurrency).toBe("USD");
    expect(before.rules.dualApproveThresholdCad).toBe("");

    // Diverge the db directly (bypassing setSetting/importConfig) so the round trip actually
    // exercises the upsert-restore path, not a no-op.
    await db.entity.update({ where: { code: entityCode }, data: { name: "WIPED", active: false } });
    await db.department.update({ where: { code: deptCode }, data: { name: "WIPED", active: false } });
    await db.category.update({ where: { name: categoryName }, data: { description: "WIPED", sageCode: null, active: false } });
    await db.appSetting.update({ where: { key: "homeCurrency" }, data: { value: "ZZZ" } });

    const result = await importConfig(admin.id, before);
    expect(result).toEqual({
      entities: before.entities.length,
      departments: before.departments.length,
      categories: before.categories.length,
      // dualApproveThresholdCad's "" was skipped, so settings count is strictly less than the
      // total number of settings fields in the bundle.
      settings: expect.any(Number),
    });

    const after = await exportConfig();
    expect(after).toEqual(before);

    const restoredEntity = await db.entity.findUniqueOrThrow({ where: { id: entity.id } });
    expect(restoredEntity.name).toBe(`RT Entity ${entityCode}`);
    expect(restoredEntity.active).toBe(true);
  });

  it("rejects a bundle whose sage.billNoTemplate lacks {SEQ}, applying nothing (no partial apply)", async () => {
    const admin = await mkUser("rt2");
    const before = await exportConfig();
    expect(before.entities.length).toBeGreaterThan(0);

    // Diverge two values that importConfig writes BEFORE it reaches the failing
    // sage.billNoTemplate write: an entity name (entities are upserted first) and
    // general.homeCurrency (settings are written in SETTING_MAP order — general, then sage —
    // so homeCurrency lands before billNoTemplate). Without this, the bad bundle would equal
    // the current db state for every pre-failure write, so `after == before` would hold even
    // against a hypothetical non-transactional implementation that applied everything up to
    // the failure and just stopped — proving nothing about rollback. Diverging real,
    // observable values and then asserting they were NOT applied is what actually proves the
    // whole write rolled back.
    const divergedEntity = before.entities[0];
    const divergedName = `${divergedEntity.name}-DIVERGED`;
    const divergedHomeCurrency = before.general.homeCurrency === "USD" ? "CAD" : "USD";

    const bad: ConfigBundle = {
      ...before,
      general: { ...before.general, homeCurrency: divergedHomeCurrency },
      entities: before.entities.map((e) => (e.code === divergedEntity.code ? { ...e, name: divergedName } : e)),
      sage: { ...before.sage, billNoTemplate: "NOSEQ-{YYYYMMDD}" },
    };

    await expect(importConfig(admin.id, bad)).rejects.toThrow(/template/);

    const after = await exportConfig();
    expect(after).toEqual(before);
    // Explicit, targeted assertions beyond the deep-equal above: the two pre-failure writes
    // specifically were rolled back, not silently skipped or coincidentally unchanged.
    expect(after.general.homeCurrency).toBe(before.general.homeCurrency);
    expect(after.general.homeCurrency).not.toBe(divergedHomeCurrency);
    expect(after.entities.find((e) => e.code === divergedEntity.code)?.name).toBe(divergedEntity.name);
  });

  it("rejects a bundle with two entities marked isDefault, applying nothing", async () => {
    const admin = await mkUser("rt3");
    const before = await exportConfig();
    expect(before.entities.length).toBeGreaterThanOrEqual(1);

    const entities = before.entities.map((e, i) => ({ ...e, isDefault: i < 2 }));
    // Guarantee at least two entities exist to mark as default; if the bundle only had one
    // entity, add a second synthetic one so the guard under test (exactly-one-default) is the
    // thing that fails, not schema validation of a single-entity bundle.
    if (entities.length < 2) {
      entities.push({ code: uniqueCode("ENT"), name: "Second Entity", isDefault: true, active: true });
    }
    const bad: ConfigBundle = { ...before, entities };

    await expect(importConfig(admin.id, bad)).rejects.toThrow(/default/);

    const afterEntities = await db.entity.findMany();
    const defaults = afterEntities.filter((e) => e.isDefault);
    expect(defaults).toHaveLength(1);
  });

  it("is idempotent: importing the same bundle twice produces stable counts and no duplicate rows", async () => {
    const admin = await mkUser("rt4");

    const entityCode = uniqueCode("ENT");
    await db.entity.create({ data: { code: entityCode, name: `Idem Entity ${entityCode}`, isDefault: false, active: true } });

    const bundle = await exportConfig();
    const entityCountBefore = await db.entity.count();

    const first = await importConfig(admin.id, bundle);
    const second = await importConfig(admin.id, bundle);

    expect(second).toEqual(first);
    const entityCountAfter = await db.entity.count();
    expect(entityCountAfter).toBe(entityCountBefore);

    const after = await exportConfig();
    expect(after).toEqual(bundle);
  });

  it("applies a bundle that makes a DIFFERENT entity the default than the db currently has, with no constraint error", async () => {
    const admin = await mkUser("rt5");

    const currentDefault = await db.entity.findFirstOrThrow({ where: { isDefault: true } });

    const codeA = uniqueCode("ENT");
    const codeB = uniqueCode("ENT");
    await db.entity.create({ data: { code: codeA, name: `Default Flip A ${codeA}`, isDefault: false, active: true } });
    await db.entity.create({ data: { code: codeB, name: `Default Flip B ${codeB}`, isDefault: false, active: true } });

    const bundle = await exportConfig();
    const newDefaultBundle: ConfigBundle = {
      ...bundle,
      entities: bundle.entities.map((e) => ({ ...e, isDefault: e.code === codeB })),
    };

    await expect(importConfig(admin.id, newDefaultBundle)).resolves.toEqual({
      entities: newDefaultBundle.entities.length,
      departments: newDefaultBundle.departments.length,
      categories: newDefaultBundle.categories.length,
      settings: expect.any(Number),
    });

    const allEntities = await db.entity.findMany();
    const defaults = allEntities.filter((e) => e.isDefault);
    expect(defaults).toHaveLength(1);
    expect(defaults[0].code).toBe(codeB);

    const oldDefault = await db.entity.findUniqueOrThrow({ where: { id: currentDefault.id } });
    expect(oldDefault.isDefault).toBe(false);
    const entityA = await db.entity.findUniqueOrThrow({ where: { code: codeA } });
    expect(entityA.isDefault).toBe(false);
  });
});
