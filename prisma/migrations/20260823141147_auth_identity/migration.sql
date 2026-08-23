-- Pluggable auth (Spec B Task 1): additive-only migration.
--
-- Adds the general per-provider identity link table (AuthIdentity) and User.passwordHash
-- for password-based login. Per a controller pre-flight ruling for this task, User.entraOid
-- is NOT dropped here — src/lib/users.ts's syncUserFromEntra still queries it, so dropping
-- it now would break the build. entraOid's removal is deferred to Task 3, once
-- syncUserFromEntra no longer references it.

-- ============================================================
-- 1. CreateTable: AuthIdentity
-- ============================================================
CREATE TABLE "AuthIdentity" (
    "id"        TEXT NOT NULL,
    "userId"    TEXT NOT NULL,
    "provider"  TEXT NOT NULL,
    "subject"   TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuthIdentity_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AuthIdentity_provider_subject_key" ON "AuthIdentity"("provider", "subject");

-- CreateIndex
CREATE INDEX "AuthIdentity_userId_idx" ON "AuthIdentity"("userId");

-- AddForeignKey
ALTER TABLE "AuthIdentity" ADD CONSTRAINT "AuthIdentity_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ============================================================
-- 2. AlterTable: User.passwordHash (nullable — not every account uses password login)
-- ============================================================
ALTER TABLE "User" ADD COLUMN "passwordHash" TEXT;
