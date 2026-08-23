import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { canAccess } from "@/lib/authz";
import { listPendingApprovals } from "@/lib/approvals";

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  // L1 (Plan 23 batch 5): only session presence was checked before — an AUDITOR could hit
  // this route directly (it's not gated by the /approvals page's own new canAccess check,
  // which a page-only fix wouldn't cover).
  if (!canAccess(session.user.role, "approvals")) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const reports = await listPendingApprovals(session.user);
  return NextResponse.json({ reports });
}
