import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { exportConfig, importConfig, importCategories } from "@/lib/config-io";
import { categoriesToCsv, categoriesFromCsv } from "@/lib/config-csv";
import { requireRoleOr403, mutationError, assertSameOrigin } from "@/lib/api-route";

// Whole-system config export/import (Plan: OSS "Spec A", Task 8) — lets an ADMIN pull the
// entire provisionable config (entities/departments/categories/settings) as one JSON bundle
// for backup/versioning/re-provisioning, or just the categories chart-of-accounts as a CSV a
// finance team can maintain in a spreadsheet. The JSON bundle path goes through the full
// validated/transactional exportConfig/importConfig pair (config-io.ts); the CSV path is
// categories-only end to end (categoriesToCsv/categoriesFromCsv + importCategories) so a
// routine chart-of-accounts upload never touches settings/entities/departments. This route is
// a thin, audited wrapper — not a second source of truth for either shape.

export async function GET(req: NextRequest) {
  const actor = await requireRoleOr403("ADMIN");
  if (actor instanceof NextResponse) return actor;

  const format = req.nextUrl.searchParams.get("format");
  if (format === "csv") {
    const categories = await db.category.findMany({ orderBy: { name: "asc" } });
    const csv = categoriesToCsv(
      categories.map((c) => ({ name: c.name, description: c.description, sageCode: c.sageCode, active: c.active }))
    );
    await db.auditLog.create({
      data: { actorId: actor.id, action: "config.exported", targetType: "Config", targetId: "config", detail: { format: "csv", categories: categories.length } },
    });
    return new NextResponse(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="categories.csv"',
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  const bundle = await exportConfig();
  await db.auditLog.create({
    data: {
      actorId: actor.id,
      action: "config.exported",
      targetType: "Config",
      targetId: "config",
      detail: {
        format: "json",
        entities: bundle.entities.length,
        departments: bundle.departments.length,
        categories: bundle.categories.length,
      },
    },
  });
  return NextResponse.json(bundle);
}

export async function POST(req: NextRequest) {
  // M9 origin check is the FIRST line of every mutating handler (src/lib/api-route.ts) — a
  // forged cross-origin request must be rejected before any auth/session work runs.
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("ADMIN");
  if (actor instanceof NextResponse) return actor;

  const format = req.nextUrl.searchParams.get("format");
  try {
    if (format === "csv") {
      const csv = await req.text();
      const rows = categoriesFromCsv(csv);
      // Categories-only write path (config-io.ts's importCategories) — touches ONLY the
      // Category table in one transaction and writes its own single config.imported audit
      // row. Deliberately NOT routed through the full-bundle importConfig: that would
      // re-write every setting/entity/department unchanged, emitting a settings.update audit
      // row per setting and bumping every Entity/Department row for a routine
      // "upload categories.csv" action.
      const imported = await importCategories(actor.id, rows);
      return NextResponse.json({ imported });
    }

    const imported = await importConfig(actor.id, await req.json());
    await db.auditLog.create({
      data: { actorId: actor.id, action: "config.imported", targetType: "Config", targetId: "config", detail: { format: "json", ...imported } },
    });
    return NextResponse.json({ imported });
  } catch (e) {
    return mutationError(e);
  }
}
