import { NextRequest, NextResponse } from "next/server";
import { revealBankingForFinance } from "@/lib/banking";
import { requireRoleOr403 } from "@/lib/api-route";

// GET: the full decrypted banking numbers for ONE user (H3 reveal). Every call writes a
// `banking.view` audit row (actor = finance user, target = the disclosed user) so each
// disclosure of direct-deposit numbers leaves a forensic trace. A user with no banking row
// maps to 404 (existence-hiding, same contract as the rest of the banking surface).
export async function GET(_req: NextRequest, { params }: { params: Promise<{ userId: string }> }) {
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const { userId } = await params;
  const row = await revealBankingForFinance(actor.id, userId);
  if (!row) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ row });
}
