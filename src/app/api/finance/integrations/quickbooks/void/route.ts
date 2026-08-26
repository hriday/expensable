// QuickBooks live-connector (Task 9): dispatches a void (delete the Bill, clear our export ref)
// for a single previously-posted report.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";
import { getSettings, getExportConfig } from "@/lib/settings";
import { quickbooksOnlineAdapter } from "@/lib/integrations/quickbooks/adapter";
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
  const config = getExportConfig(settings)["quickbooks-online"] ?? {};

  const ctx: ExportContext = {
    settings,
    config,
    actorId: actor.id,
    reexport: false,
    targetId: "quickbooks-online",
  };

  try {
    await quickbooksOnlineAdapter.void(data.reportId, ctx);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return mutationError(e, { fallback: "QuickBooks void failed" });
  }
}
