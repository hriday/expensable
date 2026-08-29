// NetSuite vendor-bill mapping — pure (no network except resolveVendorId, which is handed a
// NetSuiteClient). Groups a report's rows by entity→subsidiary and builds one vendor bill per
// group using the EXPENSE sublist (GL-coded expenses, not item lines). Fail-closed: an unmapped
// entity→subsidiary or an unmatched glCode throws rather than guessing.
import crypto from "node:crypto";
import type { ExportRow } from "@/lib/export/rows";
import type { NetSuiteClient, NsVendorBillInput } from "@/lib/integrations/netsuite/client";

export type NetSuiteLiveConfig = {
  payeeMode: "per-employee" | "single";
  singleVendorId?: string;
  subsidiaryMap: Record<string, string>;
  approvalStatus?: "approved" | "pendingApproval";
  accountOverrides?: Record<string, string>;
  departmentMap?: Record<string, string>;
  locationMap?: Record<string, string>;
  classMap?: Record<string, string>;
};

export function deriveExternalId(reportId: string, subsidiaryId: string, generation: number): string {
  return crypto
    .createHash("sha256")
    .update("netsuite-vendorbill:" + reportId + ":" + subsidiaryId + ":" + generation)
    .digest("hex")
    .slice(0, 40);
}

/**
 * Validates each distinct non-null glCode (after `overrides[glCode]`) is a member of the chart's
 * account internal ids. Throws a single Error listing every unmatched code — never a partial
 * result. Returns the Set of resolved codes actually used. Mirrors the Xero connector.
 */
export function resolveAccounts(
  rows: ExportRow[],
  accounts: { code: string }[],
  overrides: Record<string, string> = {},
): Set<string> {
  const known = new Set(accounts.map((a) => a.code));
  const resolved = new Set<string>();
  const unmatched: string[] = [];
  const distinct = new Set<string>();
  let hasNull = false;
  for (const r of rows) {
    if (r.glCode === null) hasNull = true;
    else distinct.add(r.glCode);
  }
  for (const gl of distinct) {
    const code = overrides[gl] ?? gl;
    if (known.has(code)) resolved.add(code);
    else unmatched.push(gl);
  }
  if (hasNull) unmatched.push("null");
  if (unmatched.length > 0) {
    throw new Error(`NetSuite account mapping failed — unmatched glCode(s): ${unmatched.join(", ")}`);
  }
  return resolved;
}

/**
 * Groups rows by their entity's mapped NetSuite subsidiary. A Vendor Bill is single-subsidiary,
 * so a multi-entity report becomes multiple bills. Fail-closed: an entity with no `subsidiaryMap`
 * entry throws (naming the entity) — no bill is posted for that report.
 */
export function groupBySubsidiary(rows: ExportRow[], cfg: NetSuiteLiveConfig): Map<string, ExportRow[]> {
  const groups = new Map<string, ExportRow[]>();
  for (const r of rows) {
    const sub = cfg.subsidiaryMap[r.entityCode];
    if (!sub) {
      throw new Error(`NetSuite subsidiary mapping failed — entity "${r.entityCode}" has no subsidiary in subsidiaryMap`);
    }
    const list = groups.get(sub) ?? [];
    list.push(r);
    groups.set(sub, list);
  }
  return groups;
}

/**
 * "single" mode bills the one configured vendor (throws if unset). "per-employee" mode resolves
 * the NetSuite vendor by the owner's email/name via the client and FAILS CLOSED if not found —
 * never auto-creates.
 */
export async function resolveVendorId(
  client: NetSuiteClient,
  report: { ownerName: string; ownerEmail?: string },
  cfg: NetSuiteLiveConfig,
): Promise<string> {
  if (cfg.payeeMode === "single") {
    if (!cfg.singleVendorId) throw new Error("NetSuite single payee mode requires cfg.singleVendorId to be set");
    return cfg.singleVendorId;
  }
  const lookup = report.ownerEmail ?? report.ownerName;
  const found = await client.findVendorId(lookup);
  if (!found) throw new Error(`NetSuite vendor not found for employee "${report.ownerName}" — create the vendor or use single-vendor mode`);
  return found;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Builds one Vendor Bill (REST record API) for a single subsidiary's rows, using the EXPENSE
 * sublist — one expense line per receipt, `account` = the NetSuite account internal id
 * (`overrides[glCode] ?? glCode`), `amount` = gross CAD. Department/location applied only when
 * mapped (NetSuite treats them as optional, unlike subsidiary).
 */
export function buildVendorBillInput(args: {
  report: { name: string; date: Date };
  rows: ExportRow[];
  vendorId: string;
  subsidiaryId: string;
  cfg: NetSuiteLiveConfig;
  currency: string;
}): NsVendorBillInput {
  const { report, rows, vendorId, subsidiaryId, cfg, currency } = args;
  const overrides = cfg.accountOverrides ?? {};
  const items = rows.map((r) => {
    const gl = r.glCode?.trim();
    if (!gl) throw new Error(`NetSuite bill mapping failed — missing glCode for "${r.merchant ?? "receipt"}"`);
    const line: Record<string, unknown> = {
      account: { id: overrides[gl] ?? gl },
      amount: r.cadAmount,
      memo: [r.merchant, r.reason].filter((p) => p != null && p !== "").join(" — "),
    };
    const dept = r.department != null ? cfg.departmentMap?.[r.department] : undefined;
    if (dept) line.department = { id: dept };
    const loc = cfg.locationMap?.[r.entityCode];
    if (loc) line.location = { id: loc };
    const cls = cfg.classMap?.[r.entityCode];
    if (cls) line.class = { id: cls };
    return line;
  });
  return {
    entity: { id: vendorId },
    subsidiary: { id: subsidiaryId },
    tranDate: isoDate(report.date),
    memo: report.name,
    approvalStatus: cfg.approvalStatus ?? "approved",
    currency: { refName: currency },
    expense: { items },
  };
}
