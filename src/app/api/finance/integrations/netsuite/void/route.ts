// NetSuite live connector: voids (deletes every Vendor Bill for) a single previously-posted
// report and clears our export refs.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";
import { getSettings, getExportConfig } from "@/lib/settings";
import { netsuiteOnlineAdapter } from "@/lib/integrations/netsuite/adapter";
import type { ExportContext } from "@/lib/export/adapter";

const postSchema = z.object({ reportId: z.string().min(1) });

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const data = await parseJsonBody(req, postSchema);
  if (data instanceof NextResponse) return data;

  const settings = await getSettings();
  const config = getExportConfig(settings)["netsuite-online"] ?? {};
  const ctx: ExportContext = { settings, config, actorId: actor.id, reexport: false, targetId: "netsuite-online" };

  try {
    await netsuiteOnlineAdapter.void(data.reportId, ctx);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return mutationError(e, { fallback: "NetSuite void failed" });
  }
}
