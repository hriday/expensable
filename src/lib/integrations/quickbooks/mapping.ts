// QBO Bill mapping — the pure layer that turns approved-report ExportRows into QuickBooks
// Bill JSON. No network calls here except resolveVendorId, which is handed a QboClient rather
// than reaching for one itself (keeps every other function here trivially unit-testable
// with plain fixtures — see tests/unit/qbo-mapping.test.ts). The adapter (Task 7) is the only
// caller and owns wiring a real QboClient + config in.
//
// Fail-closed by design: resolveAccounts throws (never guesses/omits) when any distinct
// glCode present in the rows can't be resolved to a QBO account, including a null glCode —
// an unmapped GL code getting silently dropped from an accounting export is worse than a
// loud failure that blocks the sync until someone fixes the mapping.
import crypto from "node:crypto";
import type { ExportRow } from "@/lib/export/rows";
import type { QboAccount, QboBillInput, QboClient } from "@/lib/integrations/quickbooks/client";

export type QboLiveConfig = {
  payeeMode: "per-employee" | "single";
  singleVendorId?: string;
  defaultTaxCodeId?: string;
  apAccountId?: string;
  accountOverrides?: Record<string, string>;
};

/**
 * Maps each distinct non-null glCode found in `rows` to a QBO account id.
 * Auto-match order: `overrides[glCode]` wins outright; otherwise match by `acctNum`, then by
 * `name`. Any distinct glCode (including `null`, represented as the literal "null" in the
 * error list) that resolves to nothing throws a single Error listing every unmatched code —
 * never a partial map.
 */
export function resolveAccounts(
  rows: ExportRow[],
  accounts: QboAccount[],
  overrides: Record<string, string> = {},
): Map<string, string> {
  const byAcctNum = new Map<string, string>();
  const byName = new Map<string, string>();
  for (const account of accounts) {
    if (account.acctNum) byAcctNum.set(account.acctNum, account.id);
    byName.set(account.name, account.id);
  }

  const distinctCodes = new Set<string>();
  let hasNullGlCode = false;
  for (const row of rows) {
    if (row.glCode === null) {
      hasNullGlCode = true;
    } else {
      distinctCodes.add(row.glCode);
    }
  }

  const map = new Map<string, string>();
  const unmatched: string[] = [];

  for (const glCode of distinctCodes) {
    const resolved = overrides[glCode] ?? byAcctNum.get(glCode) ?? byName.get(glCode);
    if (resolved) {
      map.set(glCode, resolved);
    } else {
      unmatched.push(glCode);
    }
  }
  if (hasNullGlCode) unmatched.push("null");

  if (unmatched.length > 0) {
    throw new Error(`QBO account mapping failed — unmatched glCode(s): ${unmatched.join(", ")}`);
  }

  return map;
}

/**
 * Resolves the QBO Vendor to bill against. In "single" payee mode every report bills the one
 * configured vendor (throws if unset — a live connector with no target vendor is a config
 * error, not something to guess past). In "per-employee" mode, finds-or-creates a vendor
 * named after the report owner.
 */
export async function resolveVendorId(
  client: QboClient,
  report: { ownerName: string; ownerEmail?: string },
  cfg: QboLiveConfig,
): Promise<string> {
  if (cfg.payeeMode === "single") {
    if (!cfg.singleVendorId) {
      throw new Error("QBO single payee mode requires cfg.singleVendorId to be set");
    }
    return cfg.singleVendorId;
  }

  const lookup = report.ownerEmail ?? report.ownerName;
  const existing = await client.findVendor(lookup);
  if (existing) return existing.id;

  const created = await client.createVendor(report.ownerName, report.ownerEmail);
  return created.id;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Builds the QBO Bill JSON for one report's approved receipts. One Line per receipt, amount
 * taken from `cadAmount` (never the receipt's original currency amount — the Bill is always
 * booked in CAD, matching every other export adapter's CAD convention).
 */
export function buildBillInput(args: {
  report: { id: string; name: string; date: Date };
  receipts: ExportRow[];
  vendorId: string;
  accountMap: Map<string, string>;
  cfg: QboLiveConfig;
  currency: string;
}): QboBillInput {
  const { report, receipts, vendorId, accountMap, cfg, currency } = args;

  const lines = receipts.map((receipt) => {
    const accountId = receipt.glCode !== null ? accountMap.get(receipt.glCode) : undefined;
    const description = [receipt.merchant, receipt.reason].filter((part) => part != null && part !== "").join(" — ");

    return {
      Amount: receipt.cadAmount,
      DetailType: "AccountBasedExpenseLineDetail",
      Description: description,
      AccountBasedExpenseLineDetail: {
        AccountRef: { value: accountId },
        BillableStatus: "NotBillable",
        TaxCodeRef: cfg.defaultTaxCodeId ? { value: cfg.defaultTaxCodeId } : undefined,
      },
    };
  });

  const bill: Record<string, unknown> = {
    VendorRef: { value: vendorId },
    TxnDate: isoDate(report.date),
    CurrencyRef: { value: currency },
    PrivateNote: report.name,
    GlobalTaxCalculation: "TaxExcluded",
    Line: lines,
  };
  if (cfg.apAccountId) bill.APAccountRef = { value: cfg.apAccountId };

  return bill;
}

/**
 * Deterministic Intuit `requestid` for a report's create-bill call. Keyed by reportId AND a
 * "post generation" so that:
 *  - within one generation, the SAME (reportId, generation) always yields the SAME requestid —
 *    a retried/duplicated create-bill (e.g. a network retry of the same post attempt) is
 *    naturally deduplicated by Intuit (which dedupes by requestid within a rolling window), so
 *    no duplicate Bill; and
 *  - a NEW generation yields a DIFFERENT requestid, so a re-post AFTER a void reliably creates a
 *    FRESH Bill instead of hitting Intuit's dedup window and getting the original (now-deleted)
 *    Bill back. The adapter derives the generation from the report's prior void count (Task 7).
 */
export function deriveRequestId(reportId: string, generation: number): string {
  return crypto
    .createHash("sha256")
    .update("qbo-bill:" + reportId + ":" + generation)
    .digest("hex")
    .slice(0, 32);
}
