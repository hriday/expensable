import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, Role } from "@prisma/client";
import { getSettings, setSetting, SETTINGS_KEYS } from "@/lib/settings";
import { createCategory, updateCategory } from "@/lib/categories";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, role: Role = Role.ADMIN) {
  return db.user.create({
    data: { entraOid: `cat-${tag}-${Math.random()}`, email: `${tag}-${Date.now()}-${Math.random()}@cat.test`, displayName: tag, role },
  });
}

describe("settings", () => {
  it("lists the expected allow-listed keys", () => {
    expect(SETTINGS_KEYS).toEqual([
      "qcRegistered",
      "sageLocationId",
      "sageDeptId",
      "brandPrimary",
      "brandPrimaryForeground",
      "brandAccent",
      "brandSurface",
      "autoApproveThresholdCad",
      "escalationDays",
      "dualApproveThresholdCad",
      "sageTaxDetailTaxable",
      "sageTaxDetailExempt",
      "sageBillNoTemplate",
      "homeCurrency",
    ]);
  });

  it("returns null for unset keys", async () => {
    const settings = await getSettings();
    expect(settings.qcRegistered).toBeNull();
    expect(settings.sageLocationId).toBeNull();
    expect(settings.sageDeptId).toBeNull();
  });

  it("sets an allow-listed key, reflects it in getSettings, and audits it", async () => {
    const admin = await mkUser("set1");
    const setting = await setSetting(admin.id, "qcRegistered", "true");
    expect(setting.value).toBe("true");
    const settings = await getSettings();
    expect(settings.qcRegistered).toBe("true");
    const log = await db.auditLog.findFirst({ where: { targetId: "qcRegistered", action: "settings.update" }, orderBy: { createdAt: "desc" } });
    expect(log?.actorId).toBe(admin.id);
    expect((log?.detail as { value: string })?.value).toBe("true");
  });

  it("overwrites an existing value on subsequent sets", async () => {
    const admin = await mkUser("set2");
    await setSetting(admin.id, "sageLocationId", "LOC-1");
    const updated = await setSetting(admin.id, "sageLocationId", "LOC-2");
    expect(updated.value).toBe("LOC-2");
    const settings = await getSettings();
    expect(settings.sageLocationId).toBe("LOC-2");
  });

  it("rejects a key not in the allowlist", async () => {
    const admin = await mkUser("set3");
    await expect(setSetting(admin.id, "notAKey", "x")).rejects.toThrow(/unknown setting key/i);
  });
});

describe("category admin CRUD", () => {
  it("creates a category and audits it", async () => {
    const admin = await mkUser("catc1");
    const name = `Travel-${Date.now()}-${Math.random()}`;
    const category = await createCategory(admin.id, { name, description: "Travel expenses", sageCode: "TRV" });
    expect(category.name).toBe(name);
    expect(category.sageCode).toBe("TRV");
    expect(category.active).toBe(true);
    const log = await db.auditLog.findFirst({ where: { targetId: category.id, action: "category.create" } });
    expect(log?.actorId).toBe(admin.id);
  });

  it("creates a category without a sageCode", async () => {
    const admin = await mkUser("catc2");
    const name = `Meals-${Date.now()}-${Math.random()}`;
    const category = await createCategory(admin.id, { name, description: "Meals" });
    expect(category.sageCode).toBeNull();
  });

  it("rejects a duplicate category name", async () => {
    const admin = await mkUser("catc3");
    const name = `Dup-${Date.now()}-${Math.random()}`;
    await createCategory(admin.id, { name, description: "First" });
    await expect(createCategory(admin.id, { name, description: "Second" })).rejects.toThrow(/exists/);
  });

  it("updates fields and audits category.update", async () => {
    const admin = await mkUser("catu1");
    const name = `Office-${Date.now()}-${Math.random()}`;
    const category = await createCategory(admin.id, { name, description: "Office supplies" });
    const updated = await updateCategory(admin.id, category.id, { description: "Office supplies & equipment", sageCode: "OFF" });
    expect(updated.description).toBe("Office supplies & equipment");
    expect(updated.sageCode).toBe("OFF");
    const log = await db.auditLog.findFirst({ where: { targetId: category.id, action: "category.update" } });
    expect(log?.actorId).toBe(admin.id);
  });

  it("deactivates a category via the active toggle (no delete)", async () => {
    const admin = await mkUser("catu2");
    const name = `Deprecated-${Date.now()}-${Math.random()}`;
    const category = await createCategory(admin.id, { name, description: "No longer used" });
    const updated = await updateCategory(admin.id, category.id, { active: false });
    expect(updated.active).toBe(false);
    const stillThere = await db.category.findUnique({ where: { id: category.id } });
    expect(stillThere).not.toBeNull();
  });

  it("rejects renaming to an existing category's name", async () => {
    const admin = await mkUser("catu3");
    const nameA = `A-${Date.now()}-${Math.random()}`;
    const nameB = `B-${Date.now()}-${Math.random()}`;
    await createCategory(admin.id, { name: nameA, description: "A" });
    const catB = await createCategory(admin.id, { name: nameB, description: "B" });
    await expect(updateCategory(admin.id, catB.id, { name: nameA })).rejects.toThrow(/exists/);
  });

  it("allows updating a category to its own current name (no-op rename)", async () => {
    const admin = await mkUser("catu4");
    const name = `Same-${Date.now()}-${Math.random()}`;
    const category = await createCategory(admin.id, { name, description: "Same" });
    const updated = await updateCategory(admin.id, category.id, { name, description: "Same updated" });
    expect(updated.name).toBe(name);
    expect(updated.description).toBe("Same updated");
  });

  it("rejects updating an unknown category id", async () => {
    const admin = await mkUser("catu5");
    await expect(updateCategory(admin.id, "does-not-exist", { description: "x" })).rejects.toThrow(/not found/i);
  });
});
