-- Pluggable auth (Spec B Task 3): drop the legacy Entra-specific User.entraOid column.
--
-- Per a controller pre-flight ruling this removal was moved from Task 1 to Task 3, to run
-- only AFTER src/lib/users.ts's syncUserFromEntra (the sole reader of the column) was
-- removed. Per-provider identities now live entirely in AuthIdentity — a user's first
-- sign-in creates the matching row via src/lib/auth/provision.ts, so entraOid is dead.

-- DropIndex
DROP INDEX "User_entraOid_key";

-- AlterTable
ALTER TABLE "User" DROP COLUMN "entraOid";
