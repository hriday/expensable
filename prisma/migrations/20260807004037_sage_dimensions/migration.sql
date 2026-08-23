-- Plan 13 Task 1: Sage dimensions (Entity → LOCATION_ID, Department → DEPT_ID).
--
-- Hand-edited (not the raw prisma-generated diff) to sequence as
-- additive -> data -> constrain, per the plan's Global Constraints:
--   1. create Entity + Department tables (+ their own uniqueness)
--   2. seed the one default entity (see below)
--   3. add Receipt.entityId / User.departmentId, Receipt.entityId going straight to
--      NOT NULL (safe - the default entity already exists, and a fresh install has no
--      pre-existing receipts)
--
-- OSS Spec A Task 1 (2026-08-22): this migration originally also seeded three
-- client-specific entities and ten client-specific departments here (by direct INSERT),
-- backfilling every pre-existing receipt to whichever of those three was the client's
-- chosen default. The client-specific rows have been replaced with a single generic
-- "Default"/DEFAULT entity (see step 3 below) and the ten department INSERTs were dropped
-- outright (departments are optional - User.departmentId is nullable, unlike
-- Receipt.entityId - so an install can start with zero and add its own via Admin ->
-- Configuration). The old receipt backfill (to the client's chosen default entity) was
-- dropped too - an open-source install has no pre-existing receipts to backfill.
--
-- The one default entity MUST be seeded here, in the migration, not by prisma/seed.ts:
-- docker/entrypoint-web.sh's deploy path runs `prisma migrate deploy` and then starts the
-- app directly - it never runs the seed script. Receipt.entityId is NOT NULL + FK'd to
-- Entity, so without a row here a fresh deploy would boot with zero entities and every
-- receipt upload would fail. prisma/seed.ts's DIMENSION_ENTITIES upsert (run manually / by
-- an operator, e.g. for demo data) is idempotent by code and harmlessly no-ops against the
-- row this migration already created - its update branch never touches isDefault, so it
-- can't collide with the partial unique index below either.
--
-- Editing this already-applied migration file (rather than adding a follow-up one) is safe
-- here specifically because: the public repo's `migrate deploy` always runs against a FRESH
-- database (no `_prisma_migrations` row for this migration id yet, so there is no checksum
-- to mismatch), and this branch never merges into the original private deployment's main -
-- that deployment's already-applied copy of this file, and its database, are untouched by
-- this edit.
--
-- All schema DDL (tables, indexes, FKs, the NOT NULL constraint, the partial-unique
-- "exactly one default entity" index) is unchanged from the original migration.

-- ============================================================
-- 1. CreateTable: Entity
-- ============================================================
CREATE TABLE "Entity" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "isDefault" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Entity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Entity_name_key" ON "Entity"("name");

-- CreateIndex
CREATE UNIQUE INDEX "Entity_code_key" ON "Entity"("code");

-- Server-enforced "exactly one default entity": a plain unique index on isDefault
-- would only allow one TRUE *and* one FALSE row, so this is a PARTIAL unique index
-- (Prisma's schema.prisma has no way to declare partial indexes) — it only constrains
-- rows where isDefault = true, so any number of non-default entities coexist but a
-- second concurrent "set default" transaction racing src/lib/dimensions.ts's
-- updateMany(clear-old)+update(set-new) hits this constraint and fails cleanly
-- instead of leaving two defaults.
CREATE UNIQUE INDEX "Entity_isDefault_key" ON "Entity"("isDefault") WHERE "isDefault" = true;

-- ============================================================
-- 2. CreateTable: Department
-- ============================================================
CREATE TABLE "Department" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Department_code_key" ON "Department"("code");

-- ============================================================
-- 3. Seed data — exactly one generic default entity, so Receipt.entityId (NOT NULL,
--    added below) always has somewhere to point the moment this migration finishes. No
--    departments are seeded (optional dimension, added by operators as needed). "Default" /
--    "DEFAULT" is a generic placeholder, not client data - see this file's header comment.
-- ============================================================
INSERT INTO "Entity" ("id", "name", "code", "active", "isDefault", "updatedAt") VALUES
    ('ent_default', 'Default', 'DEFAULT', true, true, CURRENT_TIMESTAMP);

-- ============================================================
-- 4. AlterTable: Receipt.entityId — added NOT NULL directly (safe: the one default
--    entity was just inserted above, and a fresh install has no pre-existing receipts to
--    backfill).
-- ============================================================
ALTER TABLE "Receipt" ADD COLUMN "entityId" TEXT NOT NULL;

-- CreateIndex
CREATE INDEX "Receipt_entityId_idx" ON "Receipt"("entityId");

-- AddForeignKey
ALTER TABLE "Receipt" ADD CONSTRAINT "Receipt_entityId_fkey" FOREIGN KEY ("entityId") REFERENCES "Entity"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ============================================================
-- 5. AlterTable: User.departmentId — nullable, stays nullable (not every
--    user has an assigned department)
-- ============================================================
ALTER TABLE "User" ADD COLUMN "departmentId" TEXT;

-- CreateIndex
CREATE INDEX "User_departmentId_idx" ON "User"("departmentId");

-- AddForeignKey
ALTER TABLE "User" ADD CONSTRAINT "User_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE SET NULL ON UPDATE CASCADE;
