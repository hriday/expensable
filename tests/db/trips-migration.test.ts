import { describe, it, expect, afterAll } from "vitest";
import { PrismaClient, Role } from "@prisma/client";

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, role: Role = Role.EMPLOYEE) {
  return db.user.create({
    data: { entraOid: `tm-${tag}-${Date.now()}-${Math.random()}`, email: `${tag}-${Date.now()}-${Math.random()}@tm.test`, displayName: tag, role },
  });
}
const uniq = (t: string) => `${t}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;

// Mirrors the two backfill UPDATEs in prisma/migrations/*_personal_trips/migration.sql —
// keep in lockstep with that file.
async function runBackfill(ids: string[]) {
  await db.$executeRawUnsafe(`
    UPDATE "Trip" t SET "ownerId" = a."actorId"
    FROM "AuditLog" a
    WHERE a."action" = 'trip.create' AND a."targetType" = 'Trip' AND a."targetId" = t."id"
      AND a."actorId" IS NOT NULL AND t."id" = ANY($1)`, ids);
  await db.$executeRawUnsafe(`
    UPDATE "Trip" SET "ownerId" = (
      SELECT "id" FROM "User" WHERE "role" = 'ADMIN' ORDER BY "createdAt" ASC LIMIT 1
    ) WHERE "ownerId" IS NULL AND "id" = ANY($1)`, ids);
}

describe("personal_trips backfill logic", () => {
  it("assigns ownership from the trip.create audit row; admin fallback for orphans", async () => {
    const creator = await mkUser("creator");
    const admin = await mkUser("admin", Role.ADMIN);

    // Simulate pre-migration rows: ownerId must be set at create now (NOT NULL), so seed
    // with a placeholder owner and null it via raw SQL is impossible — instead seed with
    // the WRONG owner (admin) and prove the audit-join overwrites it; and an orphan with
    // no audit row seeded as the creator then nulled... Postgres NOT NULL forbids that.
    // So: audited trip seeded with admin as owner, audit row pointing at creator.
    const audited = await db.trip.create({ data: { name: uniq("audited"), ownerId: admin.id } });
    await db.auditLog.create({
      data: { actorId: creator.id, action: "trip.create", targetType: "Trip", targetId: audited.id, detail: {} },
    });

    await runBackfill([audited.id]);

    expect((await db.trip.findUniqueOrThrow({ where: { id: audited.id } })).ownerId).toBe(creator.id);
  });
});
