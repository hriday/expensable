import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getSettings, setSetting } from "@/lib/settings";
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
const sageTaxDetailName = z.string().trim().min(1);
// Plan 20 (Sage BILL_NO template): same shape-only defense-in-depth as sageTaxDetailName —
// setSetting is the authority on the actual token/charset/length validation.
const sageBillNoTemplate = z.string().trim().min(1);

export async function GET() {
  const actor = await requireRoleOr403("ADMIN");
  if (actor instanceof NextResponse) return actor;
  const settings = await getSettings();
  return NextResponse.json({ settings });
}

const patchSchema = z.object({
  qcRegistered: z.boolean().optional(),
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
    if (data.sageTaxDetailTaxable !== undefined) {
      await setSetting(actor.id, "sageTaxDetailTaxable", data.sageTaxDetailTaxable);
    }
    if (data.sageTaxDetailExempt !== undefined) {
      await setSetting(actor.id, "sageTaxDetailExempt", data.sageTaxDetailExempt);
    }
    if (data.sageBillNoTemplate !== undefined) {
      await setSetting(actor.id, "sageBillNoTemplate", data.sageBillNoTemplate);
    }
    const settings = await getSettings();
    return NextResponse.json({ settings });
  } catch (e) {
    return mutationError(e, { fallback: "update failed" });
  }
}
