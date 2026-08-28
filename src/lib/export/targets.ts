// Every accounting-export target this app knows how to plug in. Deliberately pure —
// no import of @/lib/db or Prisma — so adapter modules (src/lib/export/*.ts) and any
// db-free code can depend on the target-id shape without dragging in the database client.
//
// This is the SOURCE of EXPORT_TARGET_IDS/ExportTargetId/DEFAULT_EXPORT_TARGET: they used to
// live in src/lib/settings.ts (which imports Prisma/db), creating an unwanted coupling for
// adapter modules that only need the id shape. settings.ts now re-exports these three from
// here so every existing importer of EXPORT_TARGET_IDS/ExportTargetId from "@/lib/settings"
// keeps working unchanged.
export const EXPORT_TARGET_IDS = [
  "sage-intacct",
  "quickbooks",
  "xero",
  "netsuite",
  "custom-csv",
  "quickbooks-online",
  "xero-online",
  "sage-intacct-live",
  "netsuite-online",
] as const;
export type ExportTargetId = (typeof EXPORT_TARGET_IDS)[number];
export const DEFAULT_EXPORT_TARGET: ExportTargetId = "sage-intacct";
