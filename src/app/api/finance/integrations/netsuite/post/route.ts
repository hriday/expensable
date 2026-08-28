// NetSuite live connector: posts one or more APPROVED reports to NetSuite as Vendor Bills (one
// per subsidiary). Reached from the finance UI's "Post to NetSuite" action, always targeting the
// netsuite-online adapter directly (not the generic file-download dispatch route).
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";
import { getSettings, getExportConfig } from "@/lib/settings";
import { netsuiteOnlineAdapter } from "@/lib/integrations/netsuite/adapter";
import type { ExportContext } from "@/lib/export/adapter";

const postSchema = z.object({ reportIds: z.array(z.string().min(1)).min(1) });

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const data = await parseJsonBody(req, postSchema);
  if (data instanceof NextResponse) return data;

  const settings = await getSettings();
  const config = getExportConfig(settings)["netsuite-online"] ?? {};

  try {
    netsuiteOnlineAdapter.validateConfig(config);
  } catch (e) {
    return mutationError(e, { fallback: "invalid NetSuite configuration" });
  }

  const ctx: ExportContext = { settings, config, actorId: actor.id, reexport: false, targetId: "netsuite-online" };

  try {
    const results = await netsuiteOnlineAdapter.post(data.reportIds, ctx);
    return NextResponse.json({ results });
  } catch (e) {
    return mutationError(e, { fallback: "NetSuite post failed" });
  }
}
