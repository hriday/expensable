import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { auth } from "@/auth";
import { assertSameOrigin } from "@/lib/api-route";
import { recategorizeReceipt } from "@/lib/recategorize";

const patchSchema = z.object({ categoryId: z.string().min(1) }).strict();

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
    const result = await recategorizeReceipt(session.user.id, id, parsed.data.categoryId);
    return NextResponse.json(result);
  } catch (e) {
    const message = e instanceof Error ? e.message : "recategorize failed";
    // /not found/ (missing receipt/report) and /not allowed/ (authz failure, including the
    // report's own owner) both map to 404 — existence-hiding, same house style as
    // decideReport's /not allowed/ handling in /api/reports/[id]/decide and updateReceipt's
    // ownership-mismatch handling in /api/receipts/[id]: an unauthorized caller can't tell
    // "wrong id" from "exists, but not yours to touch". /locked/ (lost the concurrent-update
    // race) maps to 409, same as updateReceipt's locked-report handling. Everything else
    // (/not eligible/, /invalid category/, /already/) falls through to the 400 default.
    const status = /not found|not allowed/.test(message) ? 404 : /locked/.test(message) ? 409 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
