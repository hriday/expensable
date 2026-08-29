// Xero ACCPAY-invoice mapping — the pure layer that turns approved-report ExportRows into
// Xero Invoice JSON (Type: "ACCPAY", i.e. a bill). No network calls here except
// resolveContactId, which is handed a XeroClient rather than reaching for one itself (keeps
// every other function here trivially unit-testable with plain fixtures — see
// tests/unit/xero-mapping.test.ts). The adapter (Task 5) is the only caller and owns wiring a
// real XeroClient + config in.
//
// Fail-closed by design: resolveAccounts throws (never guesses/omits) when any distinct
// glCode present in the rows can't be validated against the Xero chart's account codes,
// including a null glCode — an unmapped GL code getting silently dropped from an accounting
// export is worse than a loud failure that blocks the sync until someone fixes the mapping.
//
// Delta from the QBO mapping (src/lib/integrations/quickbooks/mapping.ts): Xero line items
// take the account CODE string directly as AccountCode — there's no separate QBO-style id to
// map to, so resolveAccounts validates codes are members of the chart's `code`s (after
// overrides remap) rather than mapping glCode -> account id.
import crypto from "node:crypto";
import type { ExportRow } from "@/lib/export/rows";
import type { XeroClient, XeroInvoiceInput } from "@/lib/integrations/xero/client";

export type XeroLiveConfig = {
  payeeMode: "per-employee" | "single";
  singleContactId?: string;
  defaultTaxType?: string;
  accountOverrides?: Record<string, string>;
};

/**
 * Validates each distinct non-null glCode found in `rows` (after applying
 * `overrides[glCode]`, if present) is a member of the Xero chart's account `code`s. Any
 * distinct glCode (including `null`, represented as the literal "null" in the error list)
 * that fails to resolve to a known account code throws a single Error listing every unmatched
 * code — never a partial result. Returns the Set of resolved account codes actually used
 * (post-override), for the adapter to sanity-check against, log, etc.
 */
export function resolveAccounts(
  rows: ExportRow[],
  accounts: { code: string; name: string }[],
  overrides: Record<string, string> = {},
): Set<string> {
  const knownCodes = new Set(accounts.map((account) => account.code));

  const distinctCodes = new Set<string>();
  let hasNullGlCode = false;
  for (const row of rows) {
    if (row.glCode === null) {
      hasNullGlCode = true;
    } else {
      distinctCodes.add(row.glCode);
    }
  }

  const resolved = new Set<string>();
  const unmatched: string[] = [];

  for (const glCode of distinctCodes) {
    const code = overrides[glCode] ?? glCode;
    if (knownCodes.has(code)) {
      resolved.add(code);
    } else {
      unmatched.push(glCode);
    }
  }
  if (hasNullGlCode) unmatched.push("null");

  if (unmatched.length > 0) {
    throw new Error(`Xero account mapping failed — unmatched glCode(s): ${unmatched.join(", ")}`);
  }

  return resolved;
}

/**
 * Resolves the Xero Contact to bill against. In "single" payee mode every report bills the
 * one configured contact (throws if unset — a live connector with no target contact is a
 * config error, not something to guess past). In "per-employee" mode, finds-or-creates a
 * contact named after the report owner.
 */
export async function resolveContactId(
  client: XeroClient,
  report: { ownerName: string; ownerEmail?: string },
  cfg: XeroLiveConfig,
): Promise<string> {
  if (cfg.payeeMode === "single") {
    if (!cfg.singleContactId) {
      throw new Error("Xero single payee mode requires cfg.singleContactId to be set");
    }
    return cfg.singleContactId;
  }

  const lookup = report.ownerEmail ?? report.ownerName;
  const existing = await client.findContact(lookup);
  if (existing) return existing.contactId;

  const created = await client.createContact(report.ownerName, report.ownerEmail);
  return created.contactId;
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Builds the Xero ACCPAY Invoice JSON for one report's approved receipts. One LineItem per
 * receipt, amount taken from `cadAmount` (never the receipt's original currency amount — the
 * invoice is always booked in CAD, matching every other export adapter's CAD convention).
 */
export function buildInvoiceInput(args: {
  report: { name: string; date: Date };
  receipts: ExportRow[];
  contactId: string;
  cfg: XeroLiveConfig;
  currency: string;
}): XeroInvoiceInput {
  const { report, receipts, contactId, cfg, currency } = args;
  const overrides = cfg.accountOverrides ?? {};

  const lineItems = receipts.map((receipt) => {
    const description = [receipt.merchant, receipt.reason]
      .filter((part) => part != null && part !== "")
      .join(" — ");
    const accountCode = receipt.glCode !== null ? (overrides[receipt.glCode] ?? receipt.glCode) : undefined;

    return {
      Description: description,
      Quantity: 1,
      UnitAmount: receipt.cadAmount,
      AccountCode: accountCode,
      TaxType: cfg.defaultTaxType ?? "NONE",
    };
  });

  return {
    Type: "ACCPAY",
    Contact: { ContactID: contactId },
    Date: isoDate(report.date),
    CurrencyCode: currency,
    Reference: report.name,
    Status: "AUTHORISED",
    LineItems: lineItems,
  };
}

/**
 * Deterministic Xero `Idempotency-Key` for a report's create-invoice call. Keyed by reportId
 * AND a "post generation" so that:
 *  - within one generation, the SAME (reportId, generation) always yields the SAME key — a
 *    retried/duplicated create-invoice (e.g. a network retry of the same post attempt) is
 *    naturally deduplicated by Xero, so no duplicate Invoice; and
 *  - a NEW generation yields a DIFFERENT key, so a re-post AFTER a void reliably creates a
 *    FRESH Invoice instead of hitting Xero's dedup window and getting the original (now-voided)
 *    Invoice back. The adapter derives the generation from the report's prior void count.
 */
export function deriveIdempotencyKey(reportId: string, generation: number): string {
  return crypto
    .createHash("sha256")
    .update("xero-invoice:" + reportId + ":" + generation)
    .digest("hex")
    .slice(0, 32);
}
