import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getSettings, setSetting, mergeExportConfigTarget } from "@/lib/settings";
import { resolveAdapter } from "@/lib/export/registry";
import { requireRoleOr403, parseJsonBody, mutationError, assertSameOrigin } from "@/lib/api-route";

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "must be a #rrggbb hex color");
// Plan 12 approval-rule values: allow an empty string through (the clearing/OFF sentinel —
// see CLEARABLE_KEYS in settings.ts) in addition to a well-formed value; setSetting is the
// authority on the actual format check (defense-in-depth, same precedent as hexColor above).
const autoApproveThresholdCad = z.union([z.literal(""), z.string().trim().regex(/^\d+(\.\d{1,2})?$/)]);
const escalationDays = z.union([z.literal(""), z.string().trim().regex(/^\d+$/)]);
// Plan 14 (dual approval) — same shape as autoApproveThresholdCad; setSetting is the
// authority on the actual cross-key (dual > auto) check.
const dualApproveThresholdCad = z.union([z.literal(""), z.string().trim().regex(/^\d+(\.\d{1,2})?$/)]);
// Plan 18 (Sage export tax columns): free-text Sage tax detail names — no fixed format
// (unlike the regex-shaped keys above), just non-empty after trimming; setSetting is the
// authority on the actual non-empty check (defense-in-depth, same precedent as the rest).
// Spec E Task 3 (de-Sage-ify export settings): these three fields no longer map to their own
// AppSetting keys — they're folded into exportConfig["sage-intacct"] (see the POST handler
// below), a Task 3 stopgap for this route/form; deep field validation (the old bill-no-template
// token/charset/length rules, the tax-detail non-empty rule) moves to the Sage adapter's own
// config-schema validation in a later task, so only this shape-level check remains here.
const sageTaxDetailName = z.string().trim().min(1);
const sageBillNoTemplate = z.string().trim().min(1);

export async function GET() {
  const actor = await requireRoleOr403("ADMIN");
  if (actor instanceof NextResponse) return actor;
  const settings = await getSettings();
  return NextResponse.json({ settings });
}

// homeCurrency: the org's reporting currency — a 3-letter uppercase ISO-4217 code. setSetting
// re-validates against the same CURRENCY_RE (defense in depth), so this shape check just gives a
// clean 400 before the write.
const homeCurrency = z.string().trim().regex(/^[A-Z]{3}$/, "must be a 3-letter ISO-4217 code (e.g. USD)");

const patchSchema = z.object({
  qcRegistered: z.boolean().optional(),
  homeCurrency: homeCurrency.optional(),
  brandPrimary: hexColor.optional(),
  brandPrimaryForeground: hexColor.optional(),
  brandAccent: hexColor.optional(),
  brandSurface: hexColor.optional(),
  autoApproveThresholdCad: autoApproveThresholdCad.optional(),
  escalationDays: escalationDays.optional(),
  dualApproveThresholdCad: dualApproveThresholdCad.optional(),
  sageTaxDetailTaxable: sageTaxDetailName.optional(),
  sageTaxDetailExempt: sageTaxDetailName.optional(),
  sageBillNoTemplate: sageBillNoTemplate.optional(),
});

export async function POST(req: NextRequest) {
  const originError = assertSameOrigin(req);
  if (originError) return originError;
  const actor = await requireRoleOr403("ADMIN");
  if (actor instanceof NextResponse) return actor;
  const data = await parseJsonBody(req, patchSchema);
  if (data instanceof NextResponse) return data;
  try {
    if (data.qcRegistered !== undefined) {
      await setSetting(actor.id, "qcRegistered", String(data.qcRegistered));
    }
    if (data.homeCurrency !== undefined) {
      await setSetting(actor.id, "homeCurrency", data.homeCurrency);
    }
    if (data.brandPrimary !== undefined) {
      await setSetting(actor.id, "brandPrimary", data.brandPrimary);
    }
    if (data.brandPrimaryForeground !== undefined) {
      await setSetting(actor.id, "brandPrimaryForeground", data.brandPrimaryForeground);
    }
    if (data.brandAccent !== undefined) {
      await setSetting(actor.id, "brandAccent", data.brandAccent);
    }
    if (data.brandSurface !== undefined) {
      await setSetting(actor.id, "brandSurface", data.brandSurface);
    }
    if (data.autoApproveThresholdCad !== undefined) {
      await setSetting(actor.id, "autoApproveThresholdCad", data.autoApproveThresholdCad);
    }
    if (data.escalationDays !== undefined) {
      await setSetting(actor.id, "escalationDays", data.escalationDays);
    }
    if (data.dualApproveThresholdCad !== undefined) {
      await setSetting(actor.id, "dualApproveThresholdCad", data.dualApproveThresholdCad);
    }
    // Spec E Task 3: fold the three Sage-format fields into exportConfig["sage-intacct"]
    // (one merged write/audit row) instead of three standalone sage* keys.
    const sagePatch: Record<string, string> = {};
    if (data.sageTaxDetailTaxable !== undefined) sagePatch.taxDetailTaxable = data.sageTaxDetailTaxable;
    if (data.sageTaxDetailExempt !== undefined) sagePatch.taxDetailExempt = data.sageTaxDetailExempt;
    if (data.sageBillNoTemplate !== undefined) sagePatch.billNoTemplate = data.sageBillNoTemplate;
    if (Object.keys(sagePatch).length > 0) {
      // Deep field validation (parity with /api/finance/rules and importConfig): run the Sage
      // adapter's own validateConfig on the patch before persisting, so a bill-no template
      // missing {SEQ} (which would render identical sageBillNo per report and collide on the
      // @unique at export time), or an empty tax-detail name, is rejected with a clear
      // field-level message rather than shape-checked and silently stored. validateConfig
      // trims in place, so the merged write stores the cleaned values.
      resolveAdapter("sage-intacct").validateConfig(sagePatch);
      const current = await getSettings();
      await setSetting(actor.id, "exportConfig", mergeExportConfigTarget(current, "sage-intacct", sagePatch));
    }
    const settings = await getSettings();
    return NextResponse.json({ settings });
  } catch (e) {
    return mutationError(e, { fallback: "update failed" });
  }
}
