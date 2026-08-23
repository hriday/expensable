import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { assertSameOrigin } from "@/lib/api-route";
import { deleteReport, getReportForUser, updateReport } from "@/lib/reports";
import { tripLabel } from "@/lib/trip-label";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;
  const report = await getReportForUser(session.user, id);
  if (!report) return NextResponse.json({ error: "not found" }, { status: 404 });

  // Server-compute each receipt's tripLabel and strip the raw `trip` relation before this
  // leaves the server — trips are personal (Plan 22), so a receipt on a legacy/foreign trip
  // (see docs/flows.md) would otherwise ship a third party's full email to whoever is
  // viewing this report (e.g. an approver).
  const shapedReceipts = report.receipts.map(({ trip, ...r }) => ({
    ...r,
    tripLabel: trip ? tripLabel(trip, trip.owner) : null,
  }));
  const reportWithShapedReceipts = { ...report, receipts: shapedReceipts };

  // paidAt/paidBy are finance-facing (who marked a report paid, and when) — only surface
  // them over the wire to FINANCE/ADMIN viewers, not to the report's own owner or an
  // approving manager, mirroring the initial SSR page load's gating in
  // src/app/(app)/reports/[id]/page.tsx.
  const isFinanceOrAdmin = session.user.role === "FINANCE" || session.user.role === "ADMIN";
  const responseReport = isFinanceOrAdmin
    ? reportWithShapedReceipts
    : { ...reportWithShapedReceipts, paidAt: null, paidById: null, paidBy: null };

  return NextResponse.json({ report: responseReport });
}

const patchSchema = z
  .object({
    name: z.string().min(1).optional(),
  })
  .strict();

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;
  const body = await req.json().catch(() => null);
  if (body === null) return NextResponse.json({ error: "invalid JSON body" }, { status: 400 });

  const parsed = patchSchema.safeParse(body);
  if (!parsed.success) return NextResponse.json({ error: parsed.error.message }, { status: 400 });

  try {
    const report = await updateReport(session.user.id, id, parsed.data);
    return NextResponse.json({ report });
  } catch (e) {
    const message = e instanceof Error ? e.message : "update failed";
    const status = /not allowed/.test(message) ? 404 : /locked/.test(message) ? 409 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const { id } = await params;

  try {
    await deleteReport(session.user.id, id);
    return new NextResponse(null, { status: 204 });
  } catch (e) {
    const message = e instanceof Error ? e.message : "delete failed";
    // /not found/ (missing report or non-owner, existence-hiding — see deleteReport's doc
    // comment) -> 404; /locked/ (lost the race to a concurrent status change, most notably a
    // decideReport approval) -> 409.
    const status = /not found/.test(message) ? 404 : /locked/.test(message) ? 409 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
