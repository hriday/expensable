import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { ReportStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { buildSageExport } from "@/lib/sage";
import { receiptCadAmount } from "@/lib/finance";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// `withPaid`: a never-exported report can never be paid (setReportPaid requires
// sageExportedAt not null), so the exportable list skips the paidBy join entirely - only
// the exported list (which the Paid checkbox column reads) needs it.
async function listReports(sageExportedAt: null | { not: null }, withPaid: boolean) {
  const reports = await db.expenseReport.findMany({
    where: { status: ReportStatus.APPROVED, sageExportedAt },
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
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const data = await parseJsonBody(req, postSchema);
  if (data instanceof NextResponse) return data;

  const reexport = req.nextUrl.searchParams.get("reexport") === "1";

  try {
    const { csv } = await buildSageExport(data.reportIds, { reexport, actorId: actor.id });
    const filename = `sage-export-${new Date().toISOString().slice(0, 10)}.csv`;
    return new NextResponse(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  } catch (e) {
    return mutationError(e, { fallback: "export failed" });
  }
}
