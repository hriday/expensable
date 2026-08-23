import { NextResponse } from "next/server";
import { listBankingSummaryForFinance } from "@/lib/banking";
import { requireRoleOr403 } from "@/lib/api-route";

// GET: masked summary of every user with banking info on file — NO full account numbers cross
// this response (H3 de-bulk). Full numbers require GET /api/finance/banking/[userId], which
// audits each disclosure. Only the account's last-3 digits are exposed here, to disambiguate.
export async function GET() {
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const rows = await listBankingSummaryForFinance();
  return NextResponse.json({ rows });
}
