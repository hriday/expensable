-- Personal trips (Plan 22): owner column + backfill from the trip.create audit trail,
-- per-owner name uniqueness, and removal of the never-read ExpenseReport.tripId.

ALTER TABLE "Trip" ADD COLUMN "ownerId" TEXT;

-- Backfill: every trip was created through createTrip, which audits trip.create with
-- actorId + targetId in the same transaction.
UPDATE "Trip" t SET "ownerId" = a."actorId"
FROM "AuditLog" a
WHERE a."action" = 'trip.create' AND a."targetType" = 'Trip' AND a."targetId" = t."id"
  AND a."actorId" IS NOT NULL;

-- Fallback (deleted creator / missing audit row): oldest ADMIN. Only matters if such
-- rows exist; a fresh DB has no trips and skips both updates.
UPDATE "Trip" SET "ownerId" = (
  SELECT "id" FROM "User" WHERE "role" = 'ADMIN' ORDER BY "createdAt" ASC LIMIT 1
) WHERE "ownerId" IS NULL;

ALTER TABLE "Trip" ALTER COLUMN "ownerId" SET NOT NULL;
DROP INDEX "Trip_name_key";
CREATE UNIQUE INDEX "Trip_ownerId_name_key" ON "Trip"("ownerId", "name");
CREATE INDEX "Trip_ownerId_idx" ON "Trip"("ownerId");
ALTER TABLE "Trip" ADD CONSTRAINT "Trip_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ExpenseReport" DROP CONSTRAINT "ExpenseReport_tripId_fkey";
ALTER TABLE "ExpenseReport" DROP COLUMN "tripId";
