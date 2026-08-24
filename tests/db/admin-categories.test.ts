import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, Role } from "@prisma/client";
import { getSettings, setSetting, SETTINGS_KEYS } from "@/lib/settings";
import { createCategory, updateCategory } from "@/lib/categories";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, role: Role = Role.ADMIN) {
  return db.user.create({
    data: { email: `${tag}-${Date.now()}-${Math.random()}@cat.test`, displayName: tag, role },
  });
}

describe("settings", () => {
  it("lists the expected allow-listed keys", () => {
    expect(SETTINGS_KEYS).toEqual([
      "qcRegistered",
      "brandPrimary",
      "brandPrimaryForeground",
      "brandAccent",
      "brandSurface",
      "autoApproveThresholdCad",
      "escalationDays",
      "dualApproveThresholdCad",
      "homeCurrency",
      "activeExportTarget",
      "exportConfig",
    ]);
  });

  it("returns null for unset keys", async () => {
    const settings = await getSettings();
    expect(settings.qcRegistered).toBeNull();
    expect(settings.activeExportTarget).toBeNull();
    expect(settings.exportConfig).toBeNull();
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
    await setSetting(admin.id, "activeExportTarget", "sage-intacct");
    const updated = await setSetting(admin.id, "activeExportTarget", "quickbooks");
    expect(updated.value).toBe("quickbooks");
    const settings = await getSettings();
    expect(settings.activeExportTarget).toBe("quickbooks");
    await db.appSetting.deleteMany({ where: { key: "activeExportTarget" } });
  });

  it("rejects a key not in the allowlist", async () => {
    const admin = await mkUser("set3");
    await expect(setSetting(admin.id, "notAKey", "x")).rejects.toThrow(/unknown setting key/i);
  });

  // Spec E Task 3 (de-Sage-ify export settings): setSettingTx's write-side validation for the
  // two new keys — outer-shape only for exportConfig (parses as JSON, is an object, top-level
  // keys are known export target ids); deep per-target field validation is deferred to that
  // target's adapter (Task 5/6), so a malformed *field* inside a known target (e.g. a
  // non-string billNoTemplate) is NOT rejected here. See tests/unit/settings.test.ts for the
  // pure read/merge-helper coverage (getActiveTarget/getExportConfig/mergeExportConfigTarget).
  describe("activeExportTarget / exportConfig validation", () => {
    it("rejects an activeExportTarget value that isn't a known export target id", async () => {
      const admin = await mkUser("aet-bad");
      await expect(setSetting(admin.id, "activeExportTarget", "not-a-real-target")).rejects.toThrow(/invalid value for activeExportTarget/);
    });

    it("accepts every known export target id", async () => {
      const admin = await mkUser("aet-ok");
      for (const target of ["sage-intacct", "quickbooks", "xero", "netsuite", "custom-csv"]) {
        const setting = await setSetting(admin.id, "activeExportTarget", target);
        expect(setting.value).toBe(target);
      }
      await db.appSetting.deleteMany({ where: { key: "activeExportTarget" } });
    });

    it("rejects an exportConfig value that isn't valid JSON", async () => {
      const admin = await mkUser("ec-badjson");
      await expect(setSetting(admin.id, "exportConfig", "{not json")).rejects.toThrow(/invalid value for exportConfig/);
    });

    it("rejects an exportConfig value that's valid JSON but not an object (array/primitive)", async () => {
      const admin = await mkUser("ec-notobject");
      await expect(setSetting(admin.id, "exportConfig", "[1,2,3]")).rejects.toThrow(/invalid value for exportConfig/);
      await expect(setSetting(admin.id, "exportConfig", '"just a string"')).rejects.toThrow(/invalid value for exportConfig/);
    });

    it("rejects an exportConfig value whose top-level keys aren't known export target ids", async () => {
      const admin = await mkUser("ec-badtarget");
      await expect(setSetting(admin.id, "exportConfig", JSON.stringify({ "bogus-target": {} }))).rejects.toThrow(
        /invalid value for exportConfig: unknown export target id/
      );
    });

    it("accepts a well-formed exportConfig blob and round-trips it through getSettings", async () => {
      const admin = await mkUser("ec-ok");
      const value = JSON.stringify({ "sage-intacct": { billNoTemplate: "{YYYYMMDD}-{SEQ}-X" } });
      const setting = await setSetting(admin.id, "exportConfig", value);
      expect(setting.value).toBe(value);
      const settings = await getSettings();
      expect(settings.exportConfig).toBe(value);
      await db.appSetting.deleteMany({ where: { key: "exportConfig" } });
    });
  });
});

describe("category admin CRUD", () => {
  it("creates a category and audits it", async () => {
    const admin = await mkUser("catc1");
    const name = `Travel-${Date.now()}-${Math.random()}`;
    const category = await createCategory(admin.id, { name, description: "Travel expenses", glCode: "TRV" });
    expect(category.name).toBe(name);
    expect(category.glCode).toBe("TRV");
    expect(category.active).toBe(true);
    const log = await db.auditLog.findFirst({ where: { targetId: category.id, action: "category.create" } });
    expect(log?.actorId).toBe(admin.id);
  });

  it("creates a category without a glCode", async () => {
    const admin = await mkUser("catc2");
    const name = `Meals-${Date.now()}-${Math.random()}`;
    const category = await createCategory(admin.id, { name, description: "Meals" });
    expect(category.glCode).toBeNull();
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
    const updated = await updateCategory(admin.id, category.id, { description: "Office supplies & equipment", glCode: "OFF" });
    expect(updated.description).toBe("Office supplies & equipment");
    expect(updated.glCode).toBe("OFF");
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
