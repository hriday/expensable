import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getSettings, setSetting, mergeExportConfigTarget } from "@/lib/settings";
import { EXPORT_TARGET_IDS, type ExportTargetId } from "@/lib/export/targets";
import { resolveAdapter } from "@/lib/export/registry";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

// Spec E Task 10 (rebuilt): this FINANCE|ADMIN route persists ONE export target's config
// slice. It accepts a per-target { targetId, config } object, hands `config` to the resolved
// adapter's validateConfig (which owns the deep field rules — for Sage: the BILL_NO template
// token/charset/length rules and the tax-detail non-empty rule, re-homed here from settings.ts
// in Task 5; for the generic-CSV targets: the whole-config column/format validation), and only
// on success folds it into exportConfig[targetId] via mergeExportConfigTarget — every other
// target left untouched.
//
// History (unchanged constraints): this route stays FINANCE-customizable but MUST NOT be a
// path to approval/payment gating. The approval-threshold keys (autoApproveThresholdCad/
// escalationDays/dualApproveThresholdCad) were removed from it in Plan 23 batch 5 (H2 self-
// approval hole) and remain ADMIN-only on /api/admin/settings; nothing here can touch them —
// this route only ever writes the exportConfig setting for a single target.
const postSchema = z
  .object({
    targetId: z.enum(EXPORT_TARGET_IDS),
    config: z.record(z.string(), z.unknown()),
  })
  .strict();

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const data = await parseJsonBody(req, postSchema);
  if (data instanceof NextResponse) return data;

  const targetId = data.targetId as ExportTargetId;

  // Adapter-level validation (deep field rules) — a bad config is a 4xx, surfaced verbatim.
  try {
    resolveAdapter(targetId).validateConfig(data.config);
  } catch (e) {
    return mutationError(e, { fallback: "invalid export config" });
  }

  try {
    const current = await getSettings();
    await setSetting(actor.id, "exportConfig", mergeExportConfigTarget(current, targetId, data.config));
    return NextResponse.json({ ok: true, targetId });
  } catch (e) {
    return mutationError(e, { fallback: "update failed" });
  }
}
