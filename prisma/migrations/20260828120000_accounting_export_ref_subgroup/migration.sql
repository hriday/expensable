-- Add subGroup (defaults to "" so existing rows backfill cleanly before the new unique is built),
-- then swap the (reportId, provider) unique for the composite (reportId, provider, subGroup).
-- Single-bill providers (QBO/Xero/Sage) keep subGroup="" → one row per report; NetSuite writes
-- one row per subsidiary. Data-preserving.
ALTER TABLE "AccountingExportRef" ADD COLUMN "subGroup" TEXT NOT NULL DEFAULT '';

DROP INDEX "AccountingExportRef_reportId_provider_key";

CREATE UNIQUE INDEX "AccountingExportRef_reportId_provider_subGroup_key" ON "AccountingExportRef"("reportId", "provider", "subGroup");
