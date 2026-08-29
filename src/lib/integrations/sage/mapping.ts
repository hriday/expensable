// Sage AP-bill mapping — the pure layer that turns approved-report ExportRows into a
// SageBillInput (Sage live connector, Task 3). No network calls except resolveVendorId, which is
// handed a SageClient rather than reaching for one (keeps every other function unit-testable with
// plain fixtures). Fail-closed by design: a null/blank glCode throws, and a taxed line with no
// configured taxable tax-detail name throws — an unmapped account or a silently-dropped tax
// detail in an accounting export is worse than a loud failure that blocks the sync.
//
// Mirrors src/lib/integrations/xero/mapping.ts's shape; the Sage-specific deltas are: bills carry
// a NET line amount with a separate tax entry (Xero books gross + a TaxType), and the vendor is
// resolved find-or-fail (Sage vendor master is finance-owned — we never auto-create a vendor).
import crypto from "node:crypto";
import type { ExportRow } from "@/lib/export/rows";
import { round2 } from "@/lib/finance";
import type { SageClient, SageBillInput, SageBillLine } from "@/lib/integrations/sage/client";

export type SageLiveConfig = {
  payeeMode: "per-employee" | "single";
  singleVendorId?: string;
  postingMode?: "Submit" | "Draft";
  accountOverrides?: Record<string, string>;
};

/**
 * Deterministic Sage bill externalid for a report's create_bill call, keyed by reportId AND a
 * "post generation" (the report's prior void count). Within one generation the same key lets
 * findBillByExternalId dedup a retried post; a new generation yields a new key so a re-post after
 * a void creates a FRESH bill instead of re-adopting the reversed one.
 */
export function deriveExternalId(reportId: string, generation: number): string {
  return crypto.createHash("sha256").update("sage-bill:" + reportId + ":" + generation).digest("hex").slice(0, 32);
}

/**
 * Resolves the Sage vendor id to bill against. "single" mode bills the one configured vendor
 * (throws if unset). "per-employee" mode looks the vendor up by the owner's display name (which
 * the CSV path already uses as VENDOR_ID) and FAILS CLOSED if no such vendor exists — we never
 * guess or auto-create.
 */
export async function resolveVendorId(
  client: SageClient,
  report: { ownerName: string },
  cfg: SageLiveConfig,
): Promise<string> {
  if (cfg.payeeMode === "single") {
    if (!cfg.singleVendorId) throw new Error("Sage single payee mode requires cfg.singleVendorId to be set");
    return cfg.singleVendorId;
  }
  const found = await client.findVendorId(report.ownerName);
  if (!found) throw new Error(`Sage vendor not found for employee "${report.ownerName}" — create the vendor in Sage Intacct or switch to single-vendor mode`);
  return found;
}

/**
 * One SageBillLine per row. AMOUNT is NET (cadAmount minus the CAD tax total — the tip stays in
 * the net amount, matching src/lib/sage.ts's CSV rule). taxDetailId is the taxable name when the
 * line is taxed, else the exempt name; a taxed line with no configured taxable name throws.
 */
export function buildBillLines(
  rows: ExportRow[],
  cfg: SageLiveConfig,
  taxDetail: { taxable: string | null; exempt: string },
): SageBillLine[] {
  const overrides = cfg.accountOverrides ?? {};
  return rows.map((r) => {
    const gl = r.glCode?.trim();
    if (!gl) throw new Error(`Sage bill mapping failed — missing glCode for "${r.merchant ?? "receipt"}" (${r.category ?? "uncategorized"})`);
    const glAccountNo = overrides[gl] ?? gl;
    const taxAmount = round2(r.taxCad);
    const amount = round2(r.cadAmount - r.taxCad);
    let taxDetailId: string;
    if (taxAmount > 0) {
      if (!taxDetail.taxable) throw new Error("Sage taxable tax-detail name is not configured — set it in Admin → Sage dimensions before posting a taxed receipt");
      taxDetailId = taxDetail.taxable;
    } else {
      taxDetailId = taxDetail.exempt;
    }
    return {
      glAccountNo,
      amount,
      memo: r.reason ?? undefined,
      locationId: r.entityCode,
      departmentId: r.department ?? undefined,
      taxDetailId,
      taxAmount,
    };
  });
}

export function buildBillInput(args: {
  report: { name: string; date: Date };
  rows: ExportRow[];
  vendorId: string;
  billNo: string;
  externalId: string;
  action: "Submit" | "Draft";
  cfg: SageLiveConfig;
  taxDetail: { taxable: string | null; exempt: string };
  currency: string;
}): SageBillInput {
  const { report, rows, vendorId, billNo, externalId, action, cfg, taxDetail, currency } = args;
  return {
    vendorId,
    billNo,
    externalId,
    currency,
    postingDate: report.date,
    createdDate: report.date,
    description: report.name,
    action,
    lines: buildBillLines(rows, cfg, taxDetail),
  };
}
