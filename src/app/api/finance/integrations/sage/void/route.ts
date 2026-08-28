// Sage live connector (Task 7): reverses (reverse_bill) a single previously-posted report and
// clears our export ref.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";
import { getSettings, getExportConfig } from "@/lib/settings";
import { sageIntacctLiveAdapter } from "@/lib/integrations/sage/adapter";
import type { ExportContext } from "@/lib/export/adapter";

const postSchema = z.object({ reportId: z.string().min(1) });

export async function POST(req: NextRequest) {
  // Same auth order as post/route.ts: origin check first, then the FINANCE/ADMIN role gate.
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const data = await parseJsonBody(req, postSchema);
  if (data instanceof NextResponse) return data;

  const settings = await getSettings();
  const config = getExportConfig(settings)["sage-intacct-live"] ?? {};

  const ctx: ExportContext = {
    settings,
    config,
    actorId: actor.id,
    reexport: false,
    targetId: "sage-intacct-live",
  };

  try {
    await sageIntacctLiveAdapter.void(data.reportId, ctx);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return mutationError(e, { fallback: "Sage Intacct void failed" });
  }
}
