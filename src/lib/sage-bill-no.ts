// Sage BILL_NO assignment — extracted from src/lib/sage.ts (Sage live connector, Task 4) so BOTH
// the CSV exporter (buildSageExport) and the live adapter (posts over the API) share ONE
// finance-customizable numbering scheme and ONE set of uniqueness guarantees ([sageBillDate,
// sageBillSeq] and the rendered sageBillNo). Behavior is unchanged from when this lived in
// sage.ts — the CSV suite is the regression guard.
import { Prisma } from "@prisma/client";

// Plan 20 (user: "in the sage export, the bill number needs to be changed", revised
// mid-flight to be finance-customizable): the compact (no-dash) date part of a sageBillNo -
// distinct from sage.ts's own ymd(), which is BATCH_TITLE's dashed YYYY-MM-DD.
export function ymdCompact(d: Date): string {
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
export async function assignBillNumbers(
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
export function isBillNoUniqueViolation(err: unknown): boolean {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError) || err.code !== "P2002") return false;
  const target = err.meta?.target;
  if (!Array.isArray(target)) return false;
  return target.includes("sageBillNo") || (target.includes("sageBillDate") && target.includes("sageBillSeq"));
}

// Single-report convenience for the live adapter: assigns a BILL_NO if the report has none, else
// returns the immutable stored value. Must run inside the caller's transaction. The report's
// current sageBillNo MUST be passed in (freshly read) so an already-numbered report is a no-op.
export async function assignBillNo(
  tx: Prisma.TransactionClient,
  report: { id: string; sageBillNo: string | null },
  template: string,
): Promise<string> {
  const assigned = await assignBillNumbers(tx, [report], template);
  return assigned.get(report.id) ?? report.sageBillNo!;
}
