-- CreateEnum
CREATE TYPE "ArchiveStatus" AS ENUM ('PENDING', 'BUILDING', 'READY', 'FAILED');

-- CreateTable
CREATE TABLE "ArchiveBundle" (
    "id" TEXT NOT NULL,
    "year" INTEGER NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "ArchiveStatus" NOT NULL DEFAULT 'PENDING',
    "path" TEXT,
    "sizeBytes" INTEGER,
    "manifestSha256" TEXT,
    "requestedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "ArchiveBundle_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ArchiveBundle_year_version_key" ON "ArchiveBundle"("year", "version");

-- AddForeignKey
ALTER TABLE "ArchiveBundle" ADD CONSTRAINT "ArchiveBundle_requestedById_fkey" FOREIGN KEY ("requestedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
