import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getSettings, setSetting, mergeExportConfigTarget } from "@/lib/settings";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

// Plan 12 (configurable approval rules): originally this route also accepted
// autoApproveThresholdCad/escalationDays/dualApproveThresholdCad for FINANCE to self-serve.
// H2 fix (Plan 23 batch 5): those three keys directly gate whether a report gets a human
// approver at all (submitReport's auto-approve, decideReport's dual-approve) — a FINANCE
// user could set autoApproveThresholdCad sky-high, submit their OWN report, have it
// auto-approve with no approver in the loop, then export+pay it themselves via the
// FINANCE-held /api/finance/sage + PATCH .../paid endpoints. No self-approval rule can
// survive the role it constrains being able to turn the rule off for itself, so these three
// keys are now ADMIN-only (they already exist on /api/admin/settings, unchanged) and are
// REMOVED from this route's schema entirely — not merely left unauthorized, but actually
// unparseable here (.strict() rejects them as unknown keys, same as it always rejected any
// non-rule key). Only the Sage-format keys — which don't touch approval/payment gating —
// remain FINANCE-customizable through this dedicated route.
//
// Spec E Task 3 (de-Sage-ify export settings): these three no longer map to their own
// AppSetting keys — the POST handler below folds them into exportConfig["sage-intacct"]
// instead. Deep field validation (bill-no-template token/charset/length, tax-detail
// non-empty) moves to the Sage adapter's own config-schema validation in a later task; only
// this shape-level check remains here for now.
const sageTaxDetailName = z.string().trim().min(1);
const sageBillNoTemplate = z.string().trim().min(1);

const postSchema = z
  .object({
    sageTaxDetailTaxable: sageTaxDetailName.optional(),
    sageTaxDetailExempt: sageTaxDetailName.optional(),
    sageBillNoTemplate: sageBillNoTemplate.optional(),
  })
  .strict();

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("FINANCE", "ADMIN");
  if (actor instanceof NextResponse) return actor;

  const data = await parseJsonBody(req, postSchema);
  if (data instanceof NextResponse) return data;

  try {
    const sagePatch: Record<string, string> = {};
    if (data.sageTaxDetailTaxable !== undefined) sagePatch.taxDetailTaxable = data.sageTaxDetailTaxable;
    if (data.sageTaxDetailExempt !== undefined) sagePatch.taxDetailExempt = data.sageTaxDetailExempt;
    if (data.sageBillNoTemplate !== undefined) sagePatch.billNoTemplate = data.sageBillNoTemplate;
    if (Object.keys(sagePatch).length > 0) {
      const current = await getSettings();
      await setSetting(actor.id, "exportConfig", mergeExportConfigTarget(current, "sage-intacct", sagePatch));
    }
    return NextResponse.json({
      sageTaxDetailTaxable: data.sageTaxDetailTaxable,
      sageTaxDetailExempt: data.sageTaxDetailExempt,
      sageBillNoTemplate: data.sageBillNoTemplate,
    });
  } catch (e) {
    return mutationError(e, { fallback: "update failed" });
  }
}
