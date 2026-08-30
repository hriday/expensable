import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, Role } from "@prisma/client";
import { setSetting } from "@/lib/settings";
import { exportConfig, CONFIG_SCHEMA_VERSION } from "@/lib/config-io";

const db = new PrismaClient();
afterAll(async () => {
  // This file writes homeCurrency (a shared, non-clearable AppSetting) to the DB. Delete it so it
  // doesn't leak a non-default value into other db-suite files that read it (e.g. the Sage golden
  // CSV, which is a byte-identical guard keyed on BASECURR/CURRENCY = home currency).
  await db.appSetting.deleteMany({ where: { key: "homeCurrency" } });
  await db.$disconnect();
});

function uniqueCode(prefix: string): string {
  return `${prefix}${Math.floor(Math.random() * 1_000_000)}`;
}

async function mkUser(tag: string) {
  return db.user.create({
    data: { email: `${tag}-${Date.now()}-${Math.random()}@cfgio.test`, displayName: tag, role: Role.ADMIN },
  });
}

describe("exportConfig", () => {
  it("bundles settings, entities, departments, and categories into a schema-versioned snapshot", async () => {
    const admin = await mkUser("exp1");

    const entityCode = uniqueCode("ENT");
    const entity = await db.entity.create({ data: { code: entityCode, name: `Export Entity ${entityCode}`, isDefault: false, active: true } });

    const deptCode = uniqueCode("DEP");
    const department = await db.department.create({ data: { code: deptCode, name: `Export Dept ${deptCode}`, active: true } });

    const categoryName = `Export Category ${uniqueCode("CAT")}`;
    const category = await db.category.create({ data: { name: categoryName, description: "used by config-io export test", glCode: "SAGE-1", active: true } });

    await setSetting(admin.id, "homeCurrency", "USD");
    await setSetting(admin.id, "escalationDays", "5");

    const bundle = await exportConfig();

    expect(bundle.schemaVersion).toBe(CONFIG_SCHEMA_VERSION);

    expect(bundle.general.homeCurrency).toBe("USD");
    expect(bundle.rules.escalationDays).toBe("5");

    const exportedEntity = bundle.entities.find((e) => e.code === entity.code);
    expect(exportedEntity).toEqual({ code: entity.code, name: entity.name, isDefault: false, active: true });

    const exportedDept = bundle.departments.find((d) => d.code === department.code);
    expect(exportedDept).toEqual({ code: department.code, name: department.name, active: true });

    const exportedCategory = bundle.categories.find((c) => c.name === category.name);
    expect(exportedCategory).toEqual({ name: category.name, description: category.description, glCode: "SAGE-1", active: true });
  });
});
