import { Entity, Department, Prisma } from "@prisma/client";
import { db } from "@/lib/db";

// Sage dimensions (Plan 13): Entity → LOCATION_ID (per-receipt), Department → DEPT_ID
// (per-user). Both lists are small and admin-managed; CRUD here mirrors
// src/lib/categories.ts's audit-in-transaction shape.

export async function listEntities(): Promise<Entity[]> {
  return db.entity.findMany({ orderBy: { code: "asc" } });
}

export async function listDepartments(): Promise<Department[]> {
  return db.department.findMany({ orderBy: { code: "asc" } });
}

// The entity every new receipt is stamped with at creation time (web upload, Twilio,
// mailbox/SMTP intake, and test factories all funnel through this). Queried fresh per
// call rather than cached module-wide — receipt-creation volume is tiny, and caching
// would risk stamping a stale default across an admin's default-flip.
export async function defaultEntityId(): Promise<string> {
  const entity = await db.entity.findFirst({ where: { isDefault: true } });
  if (!entity) throw new Error("no default entity configured");
  return entity.id;
}

export async function createEntity(actorId: string, data: { name: string; code: string }): Promise<Entity> {
  const name = data.name?.trim();
  const code = data.code?.trim();
  if (!name) throw new Error("entity name is required");
  if (!code) throw new Error("entity code is required");
  if (await db.entity.findUnique({ where: { name } })) throw new Error("an entity with that name already exists");
  if (await db.entity.findUnique({ where: { code } })) throw new Error("an entity with that code already exists");
  return db.$transaction(async (tx) => {
    const entity = await tx.entity.create({ data: { name, code } });
    await tx.auditLog.create({
      data: { actorId, action: "entity.create", targetType: "Entity", targetId: entity.id, detail: { name, code } },
    });
    return entity;
  });
}

export type EntityPatch = {
  name?: string;
  code?: string;
  active?: boolean;
  isDefault?: boolean;
};

// Setting a new default is an atomic flip: clear whatever entity currently holds
// isDefault (there is at most one) and set this one, in a single transaction.
//
// This flip has no row-scoped WHERE precondition to encode a "loser" the way
// setReportPaid's conditional-updateMany (payments.ts) does — any entity can legally
// become default at any time, so there's no per-target-row state that makes a concurrent
// flip invalid on its face. The safety net is instead the partial unique index
// `Entity_isDefault_key` on Entity(isDefault) WHERE isDefault (added as raw SQL in the
// sage_dimensions migration, since Prisma's schema can't declare partial indexes): when
// two flips genuinely overlap, the loser's own `updateMany({ isDefault: true -> false })`
// blocks on the row lock the winner is holding; once the winner commits, Postgres
// re-evaluates that WHERE clause against the now-committed row (still READ COMMITTED,
// deliberately not SERIALIZABLE - empirically, on fast local transactions, SERIALIZABLE's
// snapshot-at-BEGIN semantics didn't reliably catch this because the two transactions
// rarely overlap long enough to produce a genuine snapshot conflict) and finds it no
// longer matches, so the loser's clear-old-default step becomes a no-op. The loser then
// tries to set ITS OWN target to isDefault: true — which the partial unique index now
// rejects outright (P2002), because the winner's target is already the one true row. That
// unique-constraint violation is the actual "transaction fails cleanly" signal, caught
// below and normalized into a message matching /concurrent|conflict|retry/.
//
// Deactivating the current default is rejected outright (`/default/` in the message) —
// callers must set a different default first, then deactivate the old one in a second
// call (this mirrors the admin UI flow: flip default, then deactivate a non-default).
export async function updateEntity(actorId: string, id: string, patch: EntityPatch): Promise<Entity> {
  const existing = await db.entity.findUnique({ where: { id } });
  if (!existing) throw new Error("entity not found");

  const name = patch.name !== undefined ? patch.name.trim() : undefined;
  const code = patch.code !== undefined ? patch.code.trim() : undefined;
  if (name !== undefined && !name) throw new Error("entity name is required");
  if (code !== undefined && !code) throw new Error("entity code is required");

  if (patch.active === false && existing.isDefault) {
    throw new Error("cannot deactivate the default entity — set a different entity as default first");
  }

  // The inverse of the guard above: promoting an inactive entity to default (or, in one
  // call, both deactivating and promoting the same entity) would leave defaultEntityId()
  // stamping new receipts against a retired entity. `effectiveActive` accounts for a
  // simultaneous `active` change in the same patch, not just the entity's current state —
  // {isDefault: true, active: false} in a single call must be rejected exactly like
  // promoting an already-inactive entity would be.
  if (patch.isDefault === true) {
    const effectiveActive = patch.active !== undefined ? patch.active : existing.active;
    if (!effectiveActive) {
      throw new Error("cannot make an inactive entity the default — activate it first");
    }
  }

  if (name !== undefined && name !== existing.name) {
    if (await db.entity.findUnique({ where: { name } })) throw new Error("an entity with that name already exists");
  }
  if (code !== undefined && code !== existing.code) {
    if (await db.entity.findUnique({ where: { code } })) throw new Error("an entity with that code already exists");
  }

  const fields: Prisma.EntityUpdateInput = {};
  if (name !== undefined) fields.name = name;
  if (code !== undefined) fields.code = code;
  if (patch.active !== undefined) fields.active = patch.active;

  if (patch.isDefault === false) {
    throw new Error("cannot unset the default entity directly — set a different entity as default instead");
  }

  if (patch.isDefault === true) {
    try {
      return await db.$transaction(async (tx) => {
        await tx.entity.updateMany({ where: { isDefault: true }, data: { isDefault: false } });
        const updated = await tx.entity.update({ where: { id }, data: { ...fields, isDefault: true } });
        await tx.auditLog.create({
          data: { actorId, action: "entity.update", targetType: "Entity", targetId: id, detail: patch },
        });
        return updated;
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && (err.code === "P2034" || err.code === "P2002")) {
        throw new Error("could not set default entity — a concurrent default change won the race, try again");
      }
      throw err;
    }
  }

  const [updated] = await db.$transaction([
    db.entity.update({ where: { id }, data: fields }),
    db.auditLog.create({
      data: { actorId, action: "entity.update", targetType: "Entity", targetId: id, detail: patch },
    }),
  ]);
  return updated;
}

export async function createDepartment(actorId: string, data: { code: string; name: string }): Promise<Department> {
  const code = data.code?.trim();
  const name = data.name?.trim();
  if (!code) throw new Error("department code is required");
  if (!name) throw new Error("department name is required");
  if (await db.department.findUnique({ where: { code } })) throw new Error("a department with that code already exists");
  return db.$transaction(async (tx) => {
    const department = await tx.department.create({ data: { code, name } });
    await tx.auditLog.create({
      data: { actorId, action: "department.create", targetType: "Department", targetId: department.id, detail: { code, name } },
    });
    return department;
  });
}

export type DepartmentPatch = {
  name?: string;
  active?: boolean;
};

// No delete, and no code edits — code is the Sage DEPT_ID, users reference departments by
// id, so retiring one is a deactivate (active: false) via this same update, not a delete,
// mirroring categories.ts.
export async function updateDepartment(actorId: string, id: string, patch: DepartmentPatch): Promise<Department> {
  const existing = await db.department.findUnique({ where: { id } });
  if (!existing) throw new Error("department not found");

  const name = patch.name !== undefined ? patch.name.trim() : undefined;
  if (name !== undefined && !name) throw new Error("department name is required");

  const fields: Prisma.DepartmentUpdateInput = {};
  if (name !== undefined) fields.name = name;
  if (patch.active !== undefined) fields.active = patch.active;

  const [updated] = await db.$transaction([
    db.department.update({ where: { id }, data: fields }),
    db.auditLog.create({
      data: { actorId, action: "department.update", targetType: "Department", targetId: id, detail: patch },
    }),
  ]);
  return updated;
}
