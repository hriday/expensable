// Spec E Task 9: small dedicated endpoint for the /finance/export target selector.
// activeExportTarget is a finance action (which accounting system this month's export goes
// to), not an admin one, so it needs its own FINANCE-permitted write path — the existing
// /api/admin/settings route (which also writes this key) is ADMIN-only and stays that way.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { EXPORT_TARGET_IDS, setSetting } from "@/lib/settings";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

const postSchema = z
  .object({
    // Shape-checked here (non-empty string); setSetting is the authority on membership in
    // EXPORT_TARGET_IDS (defense-in-depth, same precedent as every other settings write in
    // this codebase — see settings.ts's own comments on BRAND_COLOR_KEYS etc.).
    target: z.string().min(1),
  })
  .strict();

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const data = await parseJsonBody(req, postSchema);
  if (data instanceof NextResponse) return data;

  if (!(EXPORT_TARGET_IDS as readonly string[]).includes(data.target)) {
    return NextResponse.json(
      { error: `invalid target: must be one of ${EXPORT_TARGET_IDS.join(", ")}` },
      { status: 400 }
    );
  }

  try {
    await setSetting(actor.id, "activeExportTarget", data.target);
    return NextResponse.json({ activeExportTarget: data.target });
  } catch (e) {
    return mutationError(e, { fallback: "update failed" });
  }
}
