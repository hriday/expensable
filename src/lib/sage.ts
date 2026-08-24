import { ExpenseReport, Prisma, ReportStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { receiptCadAmount, receiptTaxCadTotal, round2 } from "@/lib/finance";
import { toCsv, type CsvColumn } from "@/lib/csv";
import { getSettings, getExportConfigField } from "@/lib/settings";

// Plan 18 (user: "in the export there's no tax? That's the issue"): the exempt Sage tax
// detail name, used whenever a line has zero CAD tax and `sageTaxDetailExempt` hasn't been
// configured — evidenced by a real-world Sage Intacct AP import sample, where every single
// exempt data row carried this exact string. There is deliberately NO equivalent default for
// the *taxable* name — see the validation below.
const DEFAULT_EXEMPT_TAX_DETAIL = "GST Exempt Purchase";

// Header row: the exact, complete first line of a real Sage Intacct AP bill-import CSV
// (UTF-8 BOM stripped). 56 columns. Re-derive from an actual Sage Intacct export
// (do not hand-edit this list) if the column set ever changes.
const SAGE_HEADER = [
  "DONOTIMPORT",
  "BATCH_TITLE",
  "BILL_NO",
  "PO_NO",
  "VENDOR_ID",
  "PAYTO",
  "RETURNTO",
  "POSTING_DATE",
  "CREATED_DATE",
  "DUE_DATE",
  "TOTAL_DUE",
  "TOTAL_PAID",
  "PAID_DATE",
  "TERM_NAME",
  "DESCRIPTION",
  "BASECURR",
  "CURRENCY",
  "EXCH_RATE_DATE",
  "EXCH_RATE_TYPE_ID",
  "EXCHANGE_RATE",
  "LINE_NO",
  "MEMO",
  "ACCT_NO",
  "ACCT_LABEL",
  "LOCATION_ID",
  "DEPT_ID",
  "AMOUNT",
  "ALLOCATION_ID",
  "APBILLITEM_APACCOUNT",
  "ACTION",
  "SUPDOCID",
  "BILLABLE",
  "BILLED",
  "NAMEOFACQUIREDASSET",
  "SELECTEDASSETMODE",
  "ASSETQUANTITY",
  "INCLUDETAXINASSETCOST",
  "CLASSIFICATIONID",
  "AMORTIZATIONTEMPLATEID",
  "AMORTIZATIONSTARTDATE",
  "AMORTIZATIONENDDATE",
  "INVOICE_TYPE",
  "INVOICE_MODE",
  "TAXSOLUTIONID",
  "INCLUSIVETAX",
  "PARTIALEXEMPT",
  "TOTALTRXAMOUNT",
  "PAYMENTTAXCAPTURE",
  "TEST_FIELD",
  "APBILLITEM_CUSTOMERID",
  "APBILLITEM_VENDORID",
  "APBILLITEM_ITEMID",
  "APBILLITEM_CLASSID",
  "TAX_LINE_NO",
  "TAX_AMOUNT",
  "TAX_DETAILID",
] as const;

export const SAGE_COLUMNS: CsvColumn[] = SAGE_HEADER.map((h) => ({ key: h, label: h }));

export type BuildSageExportOpts = {
  reexport?: boolean;
  // Not part of the plan's binding signature (which is `(reportIds, opts?: { reexport? })`)
  // but threaded through as an extra optional field so the route can attribute the
  // report.sage_export / report.sage_reexport audit rows to the actor who triggered the
  // download - omitting it (e.g. a direct lib call from a script/test) just audits with a
  // null actor, same convention as other system-triggered audits in this codebase.
  actorId?: string;
};

function ymd(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function mdy(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${m}/${day}/${y}`;
}

// Plan 20 (user: "in the sage export, the bill number needs to be changed", revised
// mid-flight to be finance-customizable): the compact (no-dash) date part of a sageBillNo -
// distinct from ymd() above, which is BATCH_TITLE's dashed YYYY-MM-DD.
function ymdCompact(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

// Default rendered BILL_NO template when `sageBillNoTemplate` is unset - matches an early
// customer's own precedent (`D20260709EXP-1/-2/-3`: date + sequence + "EXP" suffix) more
// closely than the user's own first-pass proposal (plain `YYYYMMDD-NNN`), which they then revised to make
// finance-customizable in the first place - so this default itself is just the starting
// value, not the only one; src/lib/settings.ts owns validating a CUSTOM template, this module
// owns the default and the actual per-export rendering.
export const DEFAULT_BILL_NO_TEMPLATE = "{YYYYMMDD}-{SEQ}-EXP";

// {SEQ} is zero-padded to 3 digits and, per the Global Constraints, grows naturally past that
// rather than colliding if a single day's sequence somehow exceeds 999 (`padStart` only
// enforces a MINIMUM width, so seq=1000 renders "1000", not a truncated "000") - realistically
// unreachable, but must not silently wrap or misrender if it ever happens.
export function renderBillNoTemplate(template: string, yyyymmdd: string, seq: number): string {
  return template.replace(/\{YYYYMMDD\}/g, yyyymmdd).replace(/\{SEQ\}/g, String(seq).padStart(3, "0"));
}

/**
 * Assigns a Sage BILL_NO to every report in `candidates` that doesn't already have one - MUST
 * be called inside the same transaction as the caller's own writes (Global Constraints:
 * sequence derivation is transaction-safe). Sequencing state is STRUCTURAL, not parsed back
 * out of rendered strings (a custom template can make that unparseable in general): reads the
 * current max `sageBillSeq` for today's `sageBillDate` via `aggregate`, then assigns
 * incrementally across the whole batch, persisting each report's `sageBillDate`/`sageBillSeq`/
 * rendered `sageBillNo` immediately (not deferred to a batch write) so either `@unique` index
 * (`sageBillNo`, or the structural `[sageBillDate, sageBillSeq]`) catches a lost race against
 * a concurrent export as early as possible. Returns a reportId -> billNo map for the caller to
 * use when building rows; reports that already had a `sageBillNo` are simply absent from the
 * returned map (the caller falls back to the stored value for those - covers both a normal
 * re-export, which reuses it verbatim, and legacy backfill-on-touch, covered by this same
 * function for whichever reports in `candidates` are still null).
 */
async function assignBillNumbers(
  tx: Prisma.TransactionClient,
  candidates: Array<{ id: string; sageBillNo: string | null }>,
  template: string
): Promise<Map<string, string>> {
  const needsNumber = candidates.filter((r) => r.sageBillNo === null);
  if (needsNumber.length === 0) return new Map();

  const today = ymdCompact(new Date());
  const maxToday = await tx.expenseReport.aggregate({
    where: { sageBillDate: today },
    _max: { sageBillSeq: true },
  });
  let nextSeq = (maxToday._max.sageBillSeq ?? -1) + 1;

  const assigned = new Map<string, string>();
  for (const report of needsNumber) {
    const billNo = renderBillNoTemplate(template, today, nextSeq);
    // A P2002 here (another concurrent export already claimed this exact seq or rendered
    // string) propagates straight out of this function, aborting and rolling back the WHOLE
    // transaction - the top-level buildSageExport wrapper below is what retries.
    await tx.expenseReport.update({
      where: { id: report.id },
      data: { sageBillDate: today, sageBillSeq: nextSeq, sageBillNo: billNo },
    });
    assigned.set(report.id, billNo);
    nextSeq += 1;
  }
  return assigned;
}

// Either unique index (the rendered sageBillNo itself, or the structural
// [sageBillDate, sageBillSeq] pair) can be what a concurrent export's race actually trips -
// both are the same "lost the bill-number race" situation from this module's point of view.
function isBillNoUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") return false;
  const target = err.meta?.target;
  if (!Array.isArray(target)) return false;
  return target.includes("sageBillNo") || (target.includes("sageBillDate") && target.includes("sageBillSeq"));
}

function emptyRow(): Record<string, string> {
  const row: Record<string, string> = {};
  for (const key of SAGE_HEADER) row[key] = "";
  return row;
}

/**
 * Builds a Sage Intacct AP bill-import CSV for the given APPROVED report ids, and (unless
 * `reexport`) stamps `exportedAt` + audits `report.sage_export` for each in the same
 * transaction as the read/validation/build - so a concurrent double-export can't both pass
 * the "not already exported" check and both stamp/download. `reexport: true` re-downloads
 * already-exported reports without touching `exportedAt`, auditing `report.sage_reexport`
 * instead.
 *
 * Per-line dimensions (Plan 13): LOCATION_ID comes from the receipt's own `entity.code` (not
 * a global setting) - a report can carry receipts stamped to different entities, and each
 * line exports its own. DEPT_ID comes from that receipt's owner's `department.code`, and is
 * left as an empty string when the owner has no department assigned - Sage marks DEPT_ID
 * optional, and a real-world sample import ran with it empty, so a missing department
 * never blocks export the way an invalid entity does.
 *
 * Tax columns (Plan 18, user: "in the export there's no tax? That's the issue"): AMOUNT is
 * NET (`round2(receiptCadAmount(receipt) - taxCadTotal)` - the tip is not tax and stays IN
 * the net amount, since `receiptCadAmount` already includes it and only the tax total is
 * subtracted here). Every line gets exactly one tax trio - `TAX_LINE_NO: "1"`, `TAX_AMOUNT`
 * the receipt's summed CAD tax (`receiptTaxCadTotal`, so a multi-component GST+PST receipt
 * still emits one line, matching a real-world Sage import's format), and `TAX_DETAILID` the
 * configured taxable name when `TAX_AMOUNT > 0`, else the configured (or default) exempt
 * name.
 *
 * Throws (message matched by the route/UI via regex, so keep the substrings stable):
 *  - /not approved/       - one or more ids don't resolve to an APPROVED report
 *  - /cannot export your own report/ - M3 (self-dealing, Plan 23 batch 5): opts.actorId owns
 *                           one or more of the reports being exported. Checked right after
 *                           the existence/approved-status check and before every other
 *                           validation, same owner-first ordering precedent as
 *                           recategorizeReceipt/reassignReceiptEntity/setReportPaid - a
 *                           FINANCE user whose own report was legitimately approved must not
 *                           be able to export (and, via setReportPaid, pay) their own
 *                           disbursement. Only checked when opts.actorId is set (a system/
 *                           script call with no actor has no self to check against).
 *  - /already exported/   - one or more reports already have exportedAt set (!reexport)
 *  - /missing sage code/  - one or more receipts' category has no glCode
 *  - /inactive entity/    - one or more receipts' entity is inactive or has no code (named)
 *  - /tax exceeds/        - one or more receipts' tax total exceeds the receipt's CAD amount
 *                           (would export a negative net AMOUNT; a data-entry error to fix)
 *  - /sage tax detail/    - a taxed line exists but `sageTaxDetailTaxable` isn't configured
 *  - /bill number/        - lost the BILL_NO assignment race twice in a row (see the retry
 *                           wrapper below) - vanishingly rare in practice
 *
 * BILL_NO (Plan 20, user: "in the sage export, the bill number needs to be changed"):
 * assigned once, inside this same transaction, right after the export-stamp guard succeeds
 * (or, for a reexport, for any legacy report that still has none - "backfill-on-touch") -
 * see `assignBillNumbers` for the assignment/rendering contract. A concurrent export losing
 * the assignment race hits one of `sageBillNo`'s or `[sageBillDate, sageBillSeq]`'s unique
 * indexes, which aborts and rolls back this ENTIRE transaction (nothing partial survives);
 * the exported `buildSageExport` below retries the whole call exactly once before surfacing
 * `/bill number/` - documented here per the plan's "document the choice" instruction: a full
 * retry (not a narrower in-place retry) is correct because the failed attempt's rollback
 * already undid everything (including the stamp flip), so a fresh attempt starts clean.
 */
async function buildSageExportOnce(
  reportIds: string[],
  opts: BuildSageExportOpts
): Promise<{ csv: string; reports: ExpenseReport[] }> {
  return db.$transaction(async (tx) => {
    const found = await tx.expenseReport.findMany({
      where: { id: { in: reportIds } },
      include: {
        owner: { select: { id: true, displayName: true } },
        receipts: {
          include: {
            category: true,
            entity: true,
            owner: { include: { department: true } },
            // Plan 18: needed to compute each line's CAD tax total (receiptTaxCadTotal) for
            // the TAX_AMOUNT/TAX_DETAILID columns and the net AMOUNT.
            taxes: { select: { amount: true, homeAmount: true, reclaimable: true } },
          },
          orderBy: { createdAt: "asc" },
        },
      },
    });

    const foundIds = new Set(found.map((r) => r.id));
    const missingIds = reportIds.filter((id) => !foundIds.has(id));
    const notApproved = found.filter((r) => r.status !== ReportStatus.APPROVED);
    if (missingIds.length > 0 || notApproved.length > 0) {
      const offenders = [...missingIds, ...notApproved.map((r) => r.name)];
      throw new Error(`report(s) not approved: ${offenders.join(", ")}`);
    }

    // M3 (self-dealing): reject any report in this batch that opts.actorId themself owns -
    // see the docstring above for the ordering rationale. Deliberately BEFORE the
    // already-exported check below (existence/approved-status is the only thing that should
    // outrank the self-dealing rejection).
    if (opts.actorId) {
      const ownReports = found.filter((r) => r.ownerId === opts.actorId);
      if (ownReports.length > 0) {
        throw new Error(`cannot export your own report: ${ownReports.map((r) => r.name).join(", ")}`);
      }
    }

    if (!opts.reexport) {
      const alreadyExported = found.filter((r) => r.exportedAt !== null);
      if (alreadyExported.length > 0) {
        throw new Error(`report(s) already exported: ${alreadyExported.map((r) => r.name).join(", ")}`);
      }
    }

    const codeOffenders = new Set<string>();
    for (const report of found) {
      for (const receipt of report.receipts) {
        const code = receipt.category?.glCode?.trim();
        if (!code) {
          const categoryName = receipt.category?.name ?? "Uncategorized";
          const merchant = receipt.merchant ?? "Unknown merchant";
          codeOffenders.add(`${categoryName} (${merchant})`);
        }
      }
    }
    if (codeOffenders.size > 0) {
      throw new Error(`missing sage code for: ${[...codeOffenders].join(", ")}`);
    }

    // LOCATION_ID comes straight from the receipt's own entity - an inactive (retired) or
    // codeless entity can't be exported, named so finance knows exactly which entity to fix
    // or which receipt to reassign (src/lib/reassign-entity.ts).
    const entityOffenders = new Set<string>();
    for (const report of found) {
      for (const receipt of report.receipts) {
        if (!receipt.entity.active || !receipt.entity.code?.trim()) {
          entityOffenders.add(receipt.entity.name);
        }
      }
    }
    if (entityOffenders.size > 0) {
      throw new Error(`inactive entity, cannot export: ${[...entityOffenders].join(", ")}`);
    }

    // Plan 18 fix round (Important finding): before this task, gross AMOUNT was positive by
    // construction (it's just the receipt's CAD total). Net has no such guarantee - a bad
    // manual tax entry (tax amount is validated only as a positive-ish z.number(), no upper
    // bound tying it to the receipt total) exceeding the receipt's own CAD amount would
    // otherwise export a NEGATIVE expense line to Sage. A tax total greater than the receipt
    // total is always a data-entry error finance needs to fix on the receipt itself -
    // blocking (not clamping) forces that fix rather than silently exporting a wrong number.
    const negativeAmountOffenders = new Set<string>();
    for (const report of found) {
      for (const receipt of report.receipts) {
        if (receiptTaxCadTotal(receipt.taxes) > receiptCadAmount(receipt)) {
          const merchant = receipt.merchant ?? "Unknown merchant";
          negativeAmountOffenders.add(`${merchant} (${report.name})`);
        }
      }
    }
    if (negativeAmountOffenders.size > 0) {
      throw new Error(`tax exceeds receipt total, cannot export: ${[...negativeAmountOffenders].join(", ")}`);
    }

    // Tax detail names (Plan 18) + BILL_NO template (Plan 20): resolved together from the
    // same getSettings(tx) read. Exempt/template both default when unset; the taxable name
    // has NO default - a taxed line (CAD tax > 0) with sageTaxDetailTaxable unset blocks the
    // WHOLE export before anything is written, same "joins the existing pre-write validation
    // block" contract as the sage-code/entity checks above (the transaction guarantees no
    // partial stamp/file). An all-exempt export (every line's tax total is 0) never needs the
    // taxable name at all - matches the company's own history (every row of the July sample
    // is exempt).
    // Spec E Task 3 (de-Sage-ify export settings): these three used to be their own top-level
    // AppSetting rows (sageTaxDetailExempt/sageTaxDetailTaxable/sageBillNoTemplate); they now
    // live inside the generic exportConfig blob under the "sage-intacct" target id, folded
    // forward by the settings_export_config data migration. Everything below this point is
    // unchanged - same defaulting, same "taxable has no default" rule.
    const settings = await getSettings(tx);
    const exemptTaxDetail = getExportConfigField(settings, "sage-intacct", "taxDetailExempt")?.trim() || DEFAULT_EXEMPT_TAX_DETAIL;
    const taxableTaxDetail = getExportConfigField(settings, "sage-intacct", "taxDetailTaxable")?.trim() || null;
    const billNoTemplate = getExportConfigField(settings, "sage-intacct", "billNoTemplate")?.trim() || DEFAULT_BILL_NO_TEMPLATE;

    const hasTaxedLine = found.some((report) =>
      report.receipts.some((receipt) => receiptTaxCadTotal(receipt.taxes) > 0)
    );
    if (hasTaxedLine && !taxableTaxDetail) {
      throw new Error(
        "missing sage tax detail: configure the taxable Sage tax detail name in Admin → Sage dimensions before exporting a taxed receipt"
      );
    }

    // Atomic export stamp (Plan 5/13; skipped entirely when `reexport: true`) - mirrors
    // decideReport/submitReport: the WHERE re-asserts exportedAt: null, so a concurrent
    // export that already committed its own stamp between our initial read above and this
    // UPDATE causes Postgres to re-evaluate the predicate against the post-commit row (after
    // acquiring the row lock) and match zero rows for it. Comparing `count` to
    // `reportIds.length` catches that and rolls back this entire transaction - no stamp, no
    // bill number, no audit - so the loser gets the same "already exported" error a
    // sequential second call would.
    //
    // BILL_NO assignment (Plan 20) deliberately happens AFTER this guard succeeds, not
    // before: assigning a number to a report that then loses the stamp race would burn a
    // sequence slot (and, worse, a persisted-but-orphaned bill number) for an export that
    // never actually happened.
    if (!opts.reexport) {
      const flipped = await tx.expenseReport.updateMany({
        where: { id: { in: reportIds }, exportedAt: null },
        data: { exportedAt: new Date() },
      });
      if (flipped.count !== reportIds.length) {
        throw new Error("report(s) already exported: lost the race to a concurrent export");
      }
    }

    // BILL_NO (Plan 20): every report in `found` without a stored sageBillNo gets one now -
    // covers (a) every report in a normal (non-reexport) export (never has one yet,
    // guaranteed by the already-exported check above) and (b) a legacy report being
    // re-exported that predates this feature (backfill-on-touch, reexport branch only).
    const assignedBillNos = await assignBillNumbers(tx, found, billNoTemplate);

    const rows: Record<string, string>[] = [];
    for (const report of found) {
      const decidedAt = report.decidedAt ?? new Date();
      const batchTitle = `Expenses ${report.name} ${ymd(decidedAt)}`;
      // Freshly assigned above, or the immutable stored value from a prior export - never
      // both null (assignBillNumbers guarantees every report missing one gets one).
      const billNo = assignedBillNos.get(report.id) ?? report.sageBillNo!;
      let lineNo = 0;
      for (const receipt of report.receipts) {
        lineNo += 1;
        const row = emptyRow();
        row.BATCH_TITLE = batchTitle;
        row.BILL_NO = billNo;
        row.VENDOR_ID = report.owner.displayName;
        row.PAYTO = report.owner.displayName;
        row.POSTING_DATE = mdy(decidedAt);
        row.CREATED_DATE = mdy(decidedAt);
        row.DESCRIPTION = report.name;
        row.BASECURR = "CAD";
        row.CURRENCY = "CAD";
        row.LINE_NO = String(lineNo);
        row.MEMO = receipt.reason ?? "";
        row.ACCT_NO = receipt.category!.glCode!.trim();
        row.ACCT_LABEL = receipt.category!.name;
        row.LOCATION_ID = receipt.entity.code;
        row.DEPT_ID = receipt.owner.department?.code ?? "";
        // Plan 18 (user decision, binding): AMOUNT is NET — the tip is not tax and stays IN
        // the net amount (receiptCadAmount already includes it; only the CAD tax total is
        // subtracted here). One tax trio per line even for a multi-component receipt
        // (GST+PST): receiptTaxCadTotal sums every tax row on the receipt into a single
        // amount, matching a real-world Sage import's format (one tax line per receipt line,
        // not one per tax component).
        const taxCadTotal = receiptTaxCadTotal(receipt.taxes);
        row.AMOUNT = round2(receiptCadAmount(receipt) - taxCadTotal).toFixed(2);
        row.TAX_LINE_NO = "1";
        row.TAX_AMOUNT = taxCadTotal.toFixed(2);
        row.TAX_DETAILID = taxCadTotal > 0 ? taxableTaxDetail! : exemptTaxDetail;
        rows.push(row);
      }
    }

    const csv = toCsv(rows, SAGE_COLUMNS);

    if (!opts.reexport) {
      for (const report of found) {
        await tx.auditLog.create({
          data: {
            actorId: opts.actorId ?? null,
            action: "report.sage_export",
            targetType: "ExpenseReport",
            targetId: report.id,
            detail: { reportName: report.name },
          },
        });
      }
    } else {
      for (const report of found) {
        await tx.auditLog.create({
          data: {
            actorId: opts.actorId ?? null,
            action: "report.sage_reexport",
            targetType: "ExpenseReport",
            targetId: report.id,
            detail: { reportName: report.name },
          },
        });
      }
    }

    // Re-fetched (not just `found`) so the returned rows reflect every write above -
    // exportedAt (non-reexport) and, in both branches, any freshly assigned BILL_NO
    // (a normal export always assigns one; a reexport only when backfilling a legacy report).
    const reports = await tx.expenseReport.findMany({ where: { id: { in: reportIds } } });

    return { csv, reports };
  });
}

/**
 * Public entry point - wraps `buildSageExportOnce` with exactly ONE retry when the BILL_NO
 * assignment race is what caused the transaction to fail (Global Constraints: "map/retry
 * ONCE inside the export call, then surface /bill number/"). A losing transaction's rollback
 * already undid everything it did (the stamp flip included), so a full fresh attempt is safe
 * and correct - the retry doesn't need to know or care how far the first attempt got. Any
 * OTHER error (not-approved, already-exported, missing-code, etc.) propagates immediately,
 * unretried.
 */
export async function buildSageExport(
  reportIds: string[],
  opts: BuildSageExportOpts = {}
): Promise<{ csv: string; reports: ExpenseReport[] }> {
  try {
    return await buildSageExportOnce(reportIds, opts);
  } catch (err) {
    if (!isBillNoUniqueViolation(err)) throw err;
    try {
      return await buildSageExportOnce(reportIds, opts);
    } catch (retryErr) {
      if (isBillNoUniqueViolation(retryErr)) {
        throw new Error("could not assign a unique bill number: lost the race to a concurrent export twice — please retry");
      }
      throw retryErr;
    }
  }
}
