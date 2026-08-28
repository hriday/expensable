// Spec E Task 8: the accounting-export dispatch route. Replaces the Sage-only download that
// used to live in src/app/api/finance/sage/route.ts (now a thin back-compat re-export of this
// module) — the POST no longer calls buildSageExport directly, it resolves the ACTIVE export
// target from settings and dispatches through that target's adapter (Sage Intacct, or the
// config-driven generic CSV shared by quickbooks/xero/netsuite/custom-csv). The GET list
// endpoints (exportable + already-exported reports) are unchanged from the old route.
//
// NOTE the path: /api/finance/export is already taken by the finance receipt-query CSV export
// (a different feature), so this dispatch route lives at /api/finance/accounting-export. The
// finance UI still POSTs to /api/finance/sage today (kept working by the re-export shim); Task
// 9 moves it here.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ReportStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { receiptCadAmount } from "@/lib/finance";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";
import { getSettings, getActiveTarget, getExportConfig } from "@/lib/settings";
import { resolveAdapter } from "@/lib/export/registry";
import { resolveGenericConfig } from "@/lib/export/presets";
import { isLive } from "@/lib/integrations/live-adapter";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// `withPaid`: a never-exported report can never be paid (setReportPaid requires
// exportedAt not null), so the exportable list skips the paidBy join entirely - only
// the exported list (which the Paid checkbox column reads) needs it.
async function listReports(exportedAt: null | { not: null }, withPaid: boolean) {
  const reports = await db.expenseReport.findMany({
    where: { status: ReportStatus.APPROVED, exportedAt },
    include: {
      owner: { select: { displayName: true } },
      ...(withPaid ? { paidBy: { select: { displayName: true } } } : {}),
      // Plan 18 Task 2: entity.code added to the existing receipts select (no second query -
      // finance needs to see, per report, whether its receipts are all on one Sage
      // LOCATION_ID or span several before exporting, so they can fix dimensions first.
      receipts: { select: { total: true, homeAmount: true, entity: { select: { code: true } } } },
    },
    orderBy: { decidedAt: "desc" },
  });
  return reports.map((r) => ({
    id: r.id,
    name: r.name,
    owner: r.owner.displayName,
    total: round2(r.receipts.reduce((sum, x) => sum + receiptCadAmount(x), 0)),
    receiptCount: r.receipts.length,
    decidedAt: r.decidedAt ? r.decidedAt.toISOString() : null,
    paidAt: r.paidAt ? r.paidAt.toISOString() : null,
    paidByName: "paidBy" in r ? (r.paidBy?.displayName ?? null) : null,
    // Distinct entity codes across this report's receipts, sorted for a stable display order
    // - more than one means the report's receipts span multiple Sage LOCATION_IDs (the
    // "mixed" chip treatment in SageExport.tsx).
    entityCodes: [...new Set(r.receipts.map((x) => x.entity.code))].sort(),
  }));
}

// GET lists both the exportable (APPROVED, never exported) reports and the already-exported
// ones (for the re-export/re-download UI) - Task 4 only specifies the exportable shape, but
// the exported list costs nothing extra here and Task 6's UI needs it from this same route.
export async function GET() {
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const [exportable, exported] = await Promise.all([listReports(null, false), listReports({ not: null }, true)]);
  return NextResponse.json({ exportable, exported });
}

const postSchema = z.object({ reportIds: z.array(z.string().min(1)).min(1) });

export async function POST(req: NextRequest) {
  // Auth order (security-sensitive): origin check FIRST (CSRF defense, independent of role),
  // then the FINANCE/ADMIN role gate — same order the old Sage route enforced.
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const data = await parseJsonBody(req, postSchema);
  if (data instanceof NextResponse) return data;

  const reexport = req.nextUrl.searchParams.get("reexport") === "1";

  const settings = await getSettings();
  const targetId = getActiveTarget(settings);
  const adapter = resolveAdapter(targetId);

  // This route only ever streams a FILE back — a live adapter (e.g. quickbooks-online) has no
  // build()/bytes to download, it posts to an external API instead. Reject before doing any
  // config resolution or db work, so a live active target never gets treated as "nothing to
  // export" or silently marks anything exported.
  if (isLive(adapter)) {
    return NextResponse.json(
      { error: "This is a live-sync target — use its Post action on the Export page instead of Download." },
      { status: 400 }
    );
  }

  // Past the isLive() check, targetId can only be "sage-intacct" or one of the generic-CSV
  // ids (every OTHER live target would also have returned above) — the cast below is safe by
  // that runtime guard even though TS can't see it through resolveAdapter's return type.
  //
  // Sage reads its own slice of exportConfig internally (buildSageExport / getExportConfigField),
  // so it only needs whatever raw slice is stored. The generic targets need a fully-resolved,
  // preset-backed GenericCsvConfig (resolveGenericConfig never throws — it falls back to the
  // target's preset when the saved slice is absent/half-written).
  const config =
    targetId === "sage-intacct"
      ? getExportConfig(settings)["sage-intacct"]
      : resolveGenericConfig(
          settings,
          targetId as Exclude<
            typeof targetId,
            "sage-intacct" | "quickbooks-online" | "xero-online" | "sage-intacct-live" | "netsuite-online"
          >
        );

  try {
    const result = await adapter.build(data.reportIds, { settings, config, actorId: actor.id, reexport, targetId });
    return new NextResponse(result.content, {
      status: 200,
      headers: {
        "Content-Type": `${result.mimeType}; charset=utf-8`,
        "Content-Disposition": `attachment; filename="${result.filename}"`,
      },
    });
  } catch (e) {
    // Adapter build errors (missing glCode, unconfigured tax detail, already-exported, etc.)
    // surface as 4xx with the adapter's own message — never a bare 500.
    return mutationError(e, { fallback: "export failed" });
  }
}
