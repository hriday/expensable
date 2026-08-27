// Xero live-connector (Task 7): dispatches an actual post to Xero for one or more APPROVED
// reports. Unlike the file-download dispatch route (src/app/api/finance/accounting-export/route.ts),
// this route always targets the live xero-online adapter directly — it is reached from the
// finance UI's "Post to Xero" action, not the generic export-target selector.
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";
import { getSettings, getExportConfig } from "@/lib/settings";
import { xeroOnlineAdapter } from "@/lib/integrations/xero/adapter";
import type { ExportContext } from "@/lib/export/adapter";

const postSchema = z.object({ reportIds: z.array(z.string().min(1)).min(1) });

export async function POST(req: NextRequest) {
  // Auth order (security-sensitive): origin check FIRST (CSRF defense, independent of role),
  // then the FINANCE/ADMIN role gate — same order every other mutating finance route enforces.
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const data = await parseJsonBody(req, postSchema);
  if (data instanceof NextResponse) return data;

  const settings = await getSettings();
  const config = getExportConfig(settings)["xero-online"] ?? {};

  // Validate the connector's own config BEFORE attempting any post — a misconfigured connector
  // (e.g. no contact selected in single-payee mode) fails clearly as one 4xx instead of every
  // report in the batch coming back individually ok:false with the same root cause.
  try {
    xeroOnlineAdapter.validateConfig(config);
  } catch (e) {
    return mutationError(e, { fallback: "invalid Xero configuration" });
  }

  const ctx: ExportContext = {
    settings,
    config,
    actorId: actor.id,
    reexport: false,
    targetId: "xero-online",
  };

  try {
    const results = await xeroOnlineAdapter.post(data.reportIds, ctx);
    // 200 even when some (or all) reports failed to post — each PostResult carries its own ok
    // flag, so a partial failure is not a route-level error.
    return NextResponse.json({ results });
  } catch (e) {
    return mutationError(e, { fallback: "Xero post failed" });
  }
}
