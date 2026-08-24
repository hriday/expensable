-- Data migration (Task 3, Spec E "pluggable accounting exports"): de-Sage-ify the export
-- settings shape. Folds the five legacy Sage-specific AppSetting rows
-- (sageBillNoTemplate/sageTaxDetailTaxable/sageTaxDetailExempt/sageLocationId/sageDeptId)
-- into a single 'exportConfig' row shaped { [ExportTargetId]: { ...target-specific fields } },
-- seeds 'activeExportTarget' = 'sage-intacct' (the only target that has ever existed so far,
-- so it's the correct default for every existing deployment), then deletes the old rows.
-- AppSetting's PK is "key" — ON CONFLICT DO NOTHING makes both inserts safe to replay.

-- Only produce an exportConfig row if at least one legacy sage* row actually exists (a brand
-- new install with none of these set should not get a synthetic empty exportConfig row).
-- jsonb_strip_nulls drops any of the five fields whose source row is absent, so the resulting
-- object only ever contains keys that had a real configured value.
INSERT INTO "AppSetting" ("key", "value")
SELECT 'exportConfig', jsonb_build_object('sage-intacct', jsonb_strip_nulls(jsonb_build_object(
  'billNoTemplate', (SELECT value FROM "AppSetting" WHERE key = 'sageBillNoTemplate'),
  'taxDetailTaxable', (SELECT value FROM "AppSetting" WHERE key = 'sageTaxDetailTaxable'),
  'taxDetailExempt', (SELECT value FROM "AppSetting" WHERE key = 'sageTaxDetailExempt'),
  'locationId', (SELECT value FROM "AppSetting" WHERE key = 'sageLocationId'),
  'deptId', (SELECT value FROM "AppSetting" WHERE key = 'sageDeptId')
)))::text
WHERE EXISTS (SELECT 1 FROM "AppSetting" WHERE key LIKE 'sage%')
ON CONFLICT ("key") DO NOTHING;

-- Every existing deployment's only export target so far is Sage Intacct — make it the active
-- target unconditionally so getActiveTarget()/the export UI have an explicit value post-migrate
-- rather than relying solely on the in-code default.
INSERT INTO "AppSetting" ("key", "value") VALUES ('activeExportTarget', 'sage-intacct')
ON CONFLICT ("key") DO NOTHING;

DELETE FROM "AppSetting" WHERE key IN ('sageBillNoTemplate', 'sageTaxDetailTaxable', 'sageTaxDetailExempt', 'sageLocationId', 'sageDeptId');
