import { describe, it, expect, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PrismaClient, Role } from "@prisma/client";
import {
  listEntities,
  createEntity,
  updateEntity,
  defaultEntityId,
  listDepartments,
  createDepartment,
  updateDepartment,
} from "@/lib/dimensions";
import { createReceiptFromUpload } from "@/lib/receipt-files";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, role: Role = Role.ADMIN) {
  return db.user.create({
    data: { entraOid: `dim-${tag}-${Math.random()}`, email: `${tag}-${Date.now()}-${Math.random()}@dim.test`, displayName: tag, role },
  });
}

function uniqueCode(prefix: string): string {
  return `${prefix}${Math.floor(Math.random() * 1_000_000)}`;
}

describe("listEntities / defaultEntityId", () => {
  it("lists the seeded entities including exactly one default", async () => {
    // Generic bootstrap (see prisma/dimensions-seed-data.ts) ships exactly one entity
    // (code DEFAULT) — a fresh DB has no others until this file's own createEntity tests
    // run later, which is after this test.
    const entities = await listEntities();
    expect(entities.length).toBeGreaterThanOrEqual(1);
    const defaults = entities.filter((e) => e.isDefault);
    expect(defaults).toHaveLength(1);
  });

  it("resolves the id of the current default entity", async () => {
    const id = await defaultEntityId();
    const entity = await db.entity.findUniqueOrThrow({ where: { id } });
    expect(entity.isDefault).toBe(true);
  });
});

describe("createEntity", () => {
  it("creates an entity and audits entity.create", async () => {
    const admin = await mkUser("entc1");
    const name = `Test Entity ${uniqueCode("N")}`;
    const code = uniqueCode("E");
    const entity = await createEntity(admin.id, { name, code });
    expect(entity.name).toBe(name);
    expect(entity.code).toBe(code);
    expect(entity.active).toBe(true);
    expect(entity.isDefault).toBe(false);
    const log = await db.auditLog.findFirst({ where: { targetId: entity.id, action: "entity.create" } });
    expect(log?.actorId).toBe(admin.id);
  });

  it("rejects a duplicate entity name", async () => {
    const admin = await mkUser("entc2");
    const name = `Dup Entity ${uniqueCode("N")}`;
    await createEntity(admin.id, { name, code: uniqueCode("E") });
    await expect(createEntity(admin.id, { name, code: uniqueCode("E") })).rejects.toThrow(/exists/);
  });

  it("rejects a duplicate entity code", async () => {
    const admin = await mkUser("entc3");
    const code = uniqueCode("E");
    await createEntity(admin.id, { name: `A ${uniqueCode("N")}`, code });
    await expect(createEntity(admin.id, { name: `B ${uniqueCode("N")}`, code })).rejects.toThrow(/exists/);
  });

  it("rejects an empty name or code", async () => {
    const admin = await mkUser("entc4");
    await expect(createEntity(admin.id, { name: "  ", code: uniqueCode("E") })).rejects.toThrow(/required/);
    await expect(createEntity(admin.id, { name: `X ${uniqueCode("N")}`, code: "  " })).rejects.toThrow(/required/);
  });
});

describe("updateEntity", () => {
  it("updates name/code/active and audits entity.update", async () => {
    const admin = await mkUser("entu1");
    const entity = await createEntity(admin.id, { name: `Before ${uniqueCode("N")}`, code: uniqueCode("E") });
    const newName = `After ${uniqueCode("N")}`;
    const updated = await updateEntity(admin.id, entity.id, { name: newName });
    expect(updated.name).toBe(newName);
    const log = await db.auditLog.findFirst({ where: { targetId: entity.id, action: "entity.update" } });
    expect(log?.actorId).toBe(admin.id);
  });

  it("deactivates a non-default entity (no delete)", async () => {
    const admin = await mkUser("entu2");
    const entity = await createEntity(admin.id, { name: `Retire ${uniqueCode("N")}`, code: uniqueCode("E") });
    const updated = await updateEntity(admin.id, entity.id, { active: false });
    expect(updated.active).toBe(false);
    const stillThere = await db.entity.findUnique({ where: { id: entity.id } });
    expect(stillThere).not.toBeNull();
  });

  it("rejects renaming to an existing entity's name", async () => {
    const admin = await mkUser("entu3");
    const nameA = `A ${uniqueCode("N")}`;
    const entityB = await createEntity(admin.id, { name: `B ${uniqueCode("N")}`, code: uniqueCode("E") });
    await createEntity(admin.id, { name: nameA, code: uniqueCode("E") });
    await expect(updateEntity(admin.id, entityB.id, { name: nameA })).rejects.toThrow(/exists/);
  });

  it("rejects updating an unknown entity id", async () => {
    const admin = await mkUser("entu4");
    await expect(updateEntity(admin.id, "does-not-exist", { active: false })).rejects.toThrow(/not found/i);
  });

  it("atomically flips the default: clears the old default and sets the new one", async () => {
    const admin = await mkUser("entdef1");
    const before = await defaultEntityId();
    const candidate = await createEntity(admin.id, { name: `New Default ${uniqueCode("N")}`, code: uniqueCode("E") });

    const updated = await updateEntity(admin.id, candidate.id, { isDefault: true });
    expect(updated.isDefault).toBe(true);

    const oldDefault = await db.entity.findUniqueOrThrow({ where: { id: before } });
    expect(oldDefault.isDefault).toBe(false);

    const defaults = await db.entity.findMany({ where: { isDefault: true } });
    expect(defaults).toHaveLength(1);
    expect(defaults[0].id).toBe(candidate.id);

    // restore the original default so later tests/files see the same default this file started with
    await updateEntity(admin.id, before, { isDefault: true });
  });

  it("rejects deactivating the current default entity with /default/", async () => {
    const admin = await mkUser("entdef2");
    const id = await defaultEntityId();
    await expect(updateEntity(admin.id, id, { active: false })).rejects.toThrow(/default/);
    const stillDefault = await db.entity.findUniqueOrThrow({ where: { id } });
    expect(stillDefault.isDefault).toBe(true);
    expect(stillDefault.active).toBe(true);
  });

  it("rejects explicitly unsetting isDefault without designating a replacement", async () => {
    const admin = await mkUser("entdef3");
    const id = await defaultEntityId();
    await expect(updateEntity(admin.id, id, { isDefault: false })).rejects.toThrow(/default/);
    const stillDefault = await db.entity.findUniqueOrThrow({ where: { id } });
    expect(stillDefault.isDefault).toBe(true);
  });

  it("rejects promoting an already-inactive entity to default with /default/", async () => {
    const admin = await mkUser("entdef4");
    const entity = await createEntity(admin.id, { name: `Retired ${uniqueCode("N")}`, code: uniqueCode("E") });
    await updateEntity(admin.id, entity.id, { active: false });

    await expect(updateEntity(admin.id, entity.id, { isDefault: true })).rejects.toThrow(/default/);

    const stillNotDefault = await db.entity.findUniqueOrThrow({ where: { id: entity.id } });
    expect(stillNotDefault.isDefault).toBe(false);
    expect(stillNotDefault.active).toBe(false);
    const defaults = await db.entity.findMany({ where: { isDefault: true } });
    expect(defaults).toHaveLength(1);
  });

  it("rejects deactivating and promoting the same entity to default in a single call with /default/", async () => {
    const admin = await mkUser("entdef5");
    const entity = await createEntity(admin.id, { name: `Combo ${uniqueCode("N")}`, code: uniqueCode("E") });

    await expect(updateEntity(admin.id, entity.id, { isDefault: true, active: false })).rejects.toThrow(/default/);

    const unchanged = await db.entity.findUniqueOrThrow({ where: { id: entity.id } });
    expect(unchanged.isDefault).toBe(false);
    expect(unchanged.active).toBe(true); // rejected before the transaction ran - active untouched
    const defaults = await db.entity.findMany({ where: { isDefault: true } });
    expect(defaults).toHaveLength(1);
  });

  it("under two independent concurrent default-flip calls that don't genuinely overlap at the DB, both succeed in sequence and exactly one default remains (last request wins, no invariant violation)", async () => {
    // Empirically (see src/lib/dimensions.ts's updateEntity doc comment), two independent
    // fast local transactions fired via Promise.allSettled rarely overlap long enough at
    // the database level to contend for the same row - they just execute one after the
    // other, and the second's clear-old/set-new is scoped to whatever is default *by the
    // time it runs*, which by then is already the first call's target. That's a valid
    // outcome (exactly one default, no corruption), distinct from the genuinely
    // *overlapping* case exercised below, which forces a real conflict and expects a
    // clean failure instead.
    const admin = await mkUser("entrace1");
    const candidateA = await createEntity(admin.id, { name: `Race A ${uniqueCode("N")}`, code: uniqueCode("E") });
    const candidateB = await createEntity(admin.id, { name: `Race B ${uniqueCode("N")}`, code: uniqueCode("E") });
    const originalDefault = await defaultEntityId();

    const results = await Promise.allSettled([
      updateEntity(admin.id, candidateA.id, { isDefault: true }),
      updateEntity(admin.id, candidateB.id, { isDefault: true }),
    ]);

    expect(results.every((r) => r.status === "fulfilled")).toBe(true);

    const defaults = await db.entity.findMany({ where: { isDefault: true } });
    expect(defaults).toHaveLength(1);

    // restore the original default
    await updateEntity(admin.id, originalDefault, { isDefault: true });
  });

  it("under a genuinely overlapping concurrent default-flip, the loser fails cleanly (partial unique index) and exactly one default remains", async () => {
    // Forces real overlap (rather than hoping two independent calls interleave at the DB,
    // which the test above shows they usually don't): a raw transaction plays the "slow"
    // admin action, holding its clear-old-default row lock open via pg_sleep while the
    // real updateEntity() call below - the actual code under test - runs concurrently and
    // is guaranteed to contend for that same lock.
    const admin = await mkUser("entrace2");
    const slowCandidate = await createEntity(admin.id, { name: `Race Slow ${uniqueCode("N")}`, code: uniqueCode("E") });
    const fastCandidate = await createEntity(admin.id, { name: `Race Fast ${uniqueCode("N")}`, code: uniqueCode("E") });
    const originalDefault = await defaultEntityId();

    const slow = db.$transaction(async (tx) => {
      await tx.entity.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
      await tx.$executeRawUnsafe("SELECT pg_sleep(0.4)");
      return tx.entity.update({ where: { id: slowCandidate.id }, data: { isDefault: true } });
    });

    // Give the slow transaction time to acquire its row lock before firing the real call.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const fastSettled = await Promise.allSettled([updateEntity(admin.id, fastCandidate.id, { isDefault: true })]);
    await slow;

    expect(fastSettled[0].status).toBe("rejected");
    expect((fastSettled[0] as PromiseRejectedResult).reason.message).toMatch(/concurrent|conflict|retry/i);

    const defaults = await db.entity.findMany({ where: { isDefault: true } });
    expect(defaults).toHaveLength(1);
    expect(defaults[0].id).toBe(slowCandidate.id);

    // restore the original default
    await updateEntity(admin.id, originalDefault, { isDefault: true });
  });
});

describe("listDepartments", () => {
  it("lists departments (none seeded by the generic bootstrap; operators add their own via Admin -> Configuration)", async () => {
    const admin = await mkUser("deptlist1");
    const before = await listDepartments();
    const dept = await createDepartment(admin.id, { code: uniqueCode("D"), name: "Test Dept" });
    const after = await listDepartments();
    expect(after.length).toBe(before.length + 1);
    expect(after.some((d) => d.id === dept.id)).toBe(true);
  });
});

describe("createDepartment", () => {
  it("creates a department and audits department.create", async () => {
    const admin = await mkUser("deptc1");
    const code = uniqueCode("D");
    const department = await createDepartment(admin.id, { code, name: "Test Dept" });
    expect(department.code).toBe(code);
    expect(department.name).toBe("Test Dept");
    expect(department.active).toBe(true);
    const log = await db.auditLog.findFirst({ where: { targetId: department.id, action: "department.create" } });
    expect(log?.actorId).toBe(admin.id);
  });

  it("rejects a duplicate department code", async () => {
    const admin = await mkUser("deptc2");
    const code = uniqueCode("D");
    await createDepartment(admin.id, { code, name: "First" });
    await expect(createDepartment(admin.id, { code, name: "Second" })).rejects.toThrow(/exists/);
  });

  it("rejects an empty code or name", async () => {
    const admin = await mkUser("deptc3");
    await expect(createDepartment(admin.id, { code: "  ", name: "X" })).rejects.toThrow(/required/);
    await expect(createDepartment(admin.id, { code: uniqueCode("D"), name: "  " })).rejects.toThrow(/required/);
  });
});

describe("updateDepartment", () => {
  it("updates name and audits department.update", async () => {
    const admin = await mkUser("deptu1");
    const department = await createDepartment(admin.id, { code: uniqueCode("D"), name: "Before" });
    const updated = await updateDepartment(admin.id, department.id, { name: "After" });
    expect(updated.name).toBe("After");
    const log = await db.auditLog.findFirst({ where: { targetId: department.id, action: "department.update" } });
    expect(log?.actorId).toBe(admin.id);
  });

  it("deactivates a department (no delete)", async () => {
    const admin = await mkUser("deptu2");
    const department = await createDepartment(admin.id, { code: uniqueCode("D"), name: "Retire" });
    const updated = await updateDepartment(admin.id, department.id, { active: false });
    expect(updated.active).toBe(false);
    const stillThere = await db.department.findUnique({ where: { id: department.id } });
    expect(stillThere).not.toBeNull();
  });

  it("rejects updating an unknown department id", async () => {
    const admin = await mkUser("deptu3");
    await expect(updateDepartment(admin.id, "does-not-exist", { active: false })).rejects.toThrow(/not found/i);
  });
});

describe("receipt creation stamps the default entity", () => {
  let tmpDir: string;
  const origReceiptsDir = process.env.RECEIPTS_DIR;

  afterAll(() => {
    process.env.RECEIPTS_DIR = origReceiptsDir;
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("stamps the receipt with the current default entity via createReceiptFromUpload (the shared web/Twilio/email intake path)", async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dim-receipt-test-"));
    process.env.RECEIPTS_DIR = tmpDir;

    const user = await mkUser("stampowner", Role.EMPLOYEE);
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );
    const receipt = await createReceiptFromUpload(user.id, { name: "r.png", type: "image/png", bytes: png });

    const expectedDefault = await defaultEntityId();
    expect(receipt.entityId).toBe(expectedDefault);

    const row = await db.receipt.findUniqueOrThrow({ where: { id: receipt.id } });
    expect(row.entityId).toBe(expectedDefault);
  });
});
