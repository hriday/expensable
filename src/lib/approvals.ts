import { ExpenseReport, Prisma, ReportStatus, Role, User } from "@prisma/client";
import { db } from "@/lib/db";
import { enqueueSendEmail } from "@/lib/queue";
import { getSettings } from "@/lib/settings";
import { receiptCadAmount, round2 } from "@/lib/finance";

type Client = Prisma.TransactionClient | typeof db;

/**
 * Resolves who may decide on a report submitted by `ownerId`: the owner's
 * manager when one is set, otherwise every FINANCE user (any one may decide),
 * otherwise nobody.
 *
 * Accepts an optional Prisma client so callers running inside a
 * `db.$transaction` can pass `tx` and read within the same transaction
 * instead of opening a separate connection.
 */
export async function resolveApprovers(ownerId: string, client: Client = db): Promise<User[]> {
  const owner = await client.user.findUnique({ where: { id: ownerId }, include: { manager: true } });
  if (!owner) return [];
  if (owner.manager) return [owner.manager];
  return client.user.findMany({ where: { role: Role.FINANCE } });
}

/**
 * Resolves who may give the SECOND approval on a dual-approval report (Plan 14 Task 2):
 * the owner's manager's manager ("grand-manager") when one exists, otherwise every FINANCE
 * user — mirroring resolveApprovers' own manager-or-FINANCE-fallback shape one level up.
 * Always excludes the owner (no self-approval) and `firstApproverId` (no one person giving
 * both approvals), regardless of which branch resolved the candidate set.
 *
 * "When one exists" is specifically about the GRAND-manager existing — an owner whose direct
 * manager has no manager of their own still falls through to the FINANCE list, same as a
 * manager-less owner does in resolveApprovers.
 */
export async function resolveSecondApprovers(
  ownerId: string,
  firstApproverId: string,
  client: Client = db
): Promise<User[]> {
  const owner = await client.user.findUnique({
    where: { id: ownerId },
    include: { manager: { include: { manager: true } } },
  });
  if (!owner) return [];
  const candidates = owner.manager?.manager
    ? [owner.manager.manager]
    : await client.user.findMany({ where: { role: Role.FINANCE } });
  return candidates.filter((u) => u.id !== ownerId && u.id !== firstApproverId);
}

// Plan 12 (configurable approval rules): stale-approval escalation. Returns the cutoff
// Date a report's submittedAt must be at-or-before to count as escalated, or null when
// escalationDays is unset (OFF — the escalation disjunct never fires). Shared by canDecide
// and listPendingApprovals so both apply the exact same "N days" definition.
async function escalationCutoff(client: Client): Promise<Date | null> {
  const settings = await getSettings(client);
  if (!settings.escalationDays) return null;
  const days = Number(settings.escalationDays);
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

/**
 * True when `user` may decide `report`: they resolve as an approver for the
 * report's owner (manager, or FINANCE fallback for manager-less owners), the
 * report is still SUBMITTED, and the user isn't the report's own owner (no
 * self-approval, even for finance).
 *
 * Plan 12 adds a second path: any non-owner FINANCE user may also decide a SUBMITTED
 * report once it has sat for at least `escalationDays` (an AppSetting, off when unset) —
 * regardless of who the resolved approver is. The manager's own decide rights (above)
 * are unaffected either way, and self-decide is still excluded up front.
 *
 * Plan 14 (dual approval) adds a stage split, keyed on `report.firstApprovedById`:
 *  - unset (stage 1, or a single-stage report): today's logic above, unchanged — resolved
 *    approver (manager/FINANCE-fallback) or an escalated FINANCE user.
 *  - set (stage 2 — pending second approval): the actor must be a resolved SECOND approver
 *    (grand-manager, or FINANCE fallback — see resolveSecondApprovers) or an escalated
 *    FINANCE user, and in every case a DIFFERENT person than whoever gave the first
 *    approval — same-person-twice is rejected outright, checked before either path so an
 *    escalated FINANCE user who happens to also be the first approver can't requalify
 *    through the escalation door. A stage-1-only approver (e.g. the direct manager, once a
 *    grand-manager exists and gave the first approval) is NOT automatically a stage-2
 *    approver — they must independently resolve as one of the above.
 *
 * Accepts an optional client for the same reason as `resolveApprovers`.
 */
export async function canDecide(
  user: { id: string; role: Role | string },
  report: {
    ownerId: string;
    status: ReportStatus | string;
    submittedAt?: Date | null;
    firstApprovedById?: string | null;
  },
  client: Client = db
): Promise<boolean> {
  if (report.status !== ReportStatus.SUBMITTED) return false;
  if (user.id === report.ownerId) return false;
  // L1 (Plan 23 batch 5): an AUDITOR must never decide a report, even if somehow set as the
  // owner's manager (or grand-manager) — canAccess("AUDITOR","approvals") is already false
  // (src/lib/authz.ts), so this is defense-in-depth for the actual authorization gate
  // (decideReport calls canDecide directly; it's not reachable only through the /approvals
  // UI/route that canAccess protects).
  if (user.role === Role.AUDITOR) return false;

  if (report.firstApprovedById) {
    if (user.id === report.firstApprovedById) return false;
    const secondApprovers = await resolveSecondApprovers(report.ownerId, report.firstApprovedById, client);
    if (secondApprovers.some((approver) => approver.id === user.id)) return true;
    if (user.role === Role.FINANCE && report.submittedAt) {
      const cutoff = await escalationCutoff(client);
      if (cutoff && report.submittedAt <= cutoff) return true;
    }
    return false;
  }

  const approvers = await resolveApprovers(report.ownerId, client);
  if (approvers.some((approver) => approver.id === user.id)) return true;

  if (user.role === Role.FINANCE && report.submittedAt) {
    const cutoff = await escalationCutoff(client);
    if (cutoff && report.submittedAt <= cutoff) return true;
  }

  return false;
}

export type DecideInput = { decision: "APPROVED" | "REJECTED"; comment?: string };

/**
 * Decides a SUBMITTED report — approve, reject, or (Plan 14 Task 2) first-approve a report
 * whose CAD total exceeds the configured dualApproveThresholdCad setting.
 *
 * REJECTED always flips outright regardless of stage: a first-approved-but-not-yet-finalized
 * report can still be rejected by anyone canDecide's stage-2 branch allows, same as before —
 * dual approval only gates the APPROVED path, never rejection.
 *
 * APPROVED branches on `report.firstApprovedById`:
 *  - unset: check whether dual approval is required — read dualApproveThresholdCad inside
 *    this same transaction (getSettings(tx), same pattern submitReport uses for
 *    auto-approve) and compare the report's CAD total (round2(Σ receiptCadAmount(r)), the
 *    same summation auto-approve/Sage use) STRICTLY against it. One deliberate edge case:
 *    this check runs fresh on every APPROVED decide call, not just the first — a report
 *    that's already in stage 2 (firstApprovedById set) skips this branch entirely and goes
 *    straight to the final flip below, even if its total no longer exceeds the threshold at
 *    second-decide time. Recategorize/FX can't change a SUBMITTED report's total, and
 *    receipts can't be removed from a SUBMITTED report, so this is a narrow window (only a
 *    threshold *setting* change between the two approvals could cause it) — treating each
 *    decide call independently, rather than trying to "downgrade" a report already
 *    mid-flight back to single-stage, is simpler and safer: the second approval is still
 *    required once triggered.
 *    - required: conditional `updateMany({firstApprovedById: null, status: SUBMITTED})`
 *      stamps firstApprovedById/firstApprovedAt and leaves status SUBMITTED — count !== 1
 *      means a concurrent first-approve won the race, throws /already/. Audits
 *      `report.first_approve` and returns early (no `report.approve`, no decided email —
 *      the second approval hasn't happened yet).
 *    - not required (dual off, or total <= threshold): falls through to the final flip
 *      below, identical to today's single-stage behavior.
 *  - set (stage 2): falls straight through to the final flip below.
 *
 * Final flip (single-stage APPROVED, stage-2 APPROVED, or REJECTED at any stage): the
 * existing conditional SUBMITTED-status updateMany (decidedAt, approverComment) + existing
 * `report.approve`/`report.reject` audit — unchanged from pre-Plan-14 behavior.
 */
export async function decideReport(
  actor: { id: string; role: Role | string },
  reportId: string,
  input: DecideInput
): Promise<ExpenseReport> {
  const comment = input.comment?.trim() ? input.comment.trim() : undefined;
  if (input.decision === "REJECTED" && !comment) {
    throw new Error("a comment is required to reject a report");
  }

  const result = await db.$transaction(async (tx) => {
    const report = await tx.expenseReport.findUnique({ where: { id: reportId } });
    if (!report) throw new Error("not allowed: report not found");

    const allowed = await canDecide(actor, report, tx);
    if (!allowed) throw new Error("not allowed: you may not decide this report");

    if (input.decision === "APPROVED" && report.firstApprovedById === null) {
      const settings = await getSettings(tx);
      let dualRequired = false;
      if (settings.dualApproveThresholdCad) {
        const threshold = Number(settings.dualApproveThresholdCad);
        const receipts = await tx.receipt.findMany({
          where: { reportId },
          select: { total: true, homeAmount: true },
        });
        const totalCad = round2(receipts.reduce((sum, r) => sum + receiptCadAmount(r), 0));
        dualRequired = totalCad > threshold;
      }

      if (dualRequired) {
        const now = new Date();
        // Conditional on firstApprovedById still null (in addition to status = SUBMITTED,
        // which canDecide already required) so two concurrent first-approve attempts can't
        // both land: the loser's updateMany matches zero rows.
        const flipped = await tx.expenseReport.updateMany({
          where: { id: reportId, status: ReportStatus.SUBMITTED, firstApprovedById: null },
          data: { firstApprovedById: actor.id, firstApprovedAt: now },
        });
        if (flipped.count !== 1) {
          throw new Error("already first-approved: awaiting the second approval");
        }

        await tx.auditLog.create({
          data: {
            actorId: actor.id,
            action: "report.first_approve",
            targetType: "ExpenseReport",
            targetId: reportId,
            detail: { comment: comment ?? null },
          },
        });

        return { stage: "first_approved" as const, report: await tx.expenseReport.findUniqueOrThrow({ where: { id: reportId } }) };
      }
    }

    const newStatus = input.decision === "APPROVED" ? ReportStatus.APPROVED : ReportStatus.REJECTED;

    // Conditional on status = SUBMITTED so two concurrent decisions can't both land:
    // whichever transaction commits first flips the row, and the loser's updateMany
    // matches zero rows (the row no longer reads SUBMITTED) rather than racing the write.
    const flipped = await tx.expenseReport.updateMany({
      where: { id: reportId, status: ReportStatus.SUBMITTED },
      data: { status: newStatus, decidedAt: new Date(), approverComment: comment ?? null },
    });
    if (flipped.count !== 1) {
      throw new Error("not allowed: this report has already been decided");
    }

    await tx.auditLog.create({
      data: {
        actorId: actor.id,
        action: input.decision === "APPROVED" ? "report.approve" : "report.reject",
        targetType: "ExpenseReport",
        targetId: reportId,
        detail: { decision: input.decision, comment: comment ?? null },
      },
    });

    return { stage: "decided" as const, report: await tx.expenseReport.findUniqueOrThrow({ where: { id: reportId } }) };
  });

  const emailKind = result.stage === "first_approved" ? "report-first-approved" : "report-decided";
  try {
    await enqueueSendEmail(emailKind, reportId);
  } catch (err) {
    // Enqueueing is best-effort from the decider's point of view: the decision is
    // already committed, so a queue outage shouldn't fail the request. Leave an audit
    // trail so the failure is visible instead of silently vanishing.
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[approvals] failed to enqueue ${emailKind} email for report ${reportId}:`, err);
    await db.auditLog.create({
      data: {
        actorId: actor.id,
        action: "email.failed",
        targetType: "ExpenseReport",
        targetId: reportId,
        detail: { to: "unqueued", subject: emailKind, error: message },
      },
    });
  }
  return result.report;
}

export async function listPendingApprovals(user: { id: string; role: Role | string }) {
  // Escalation only ever adds reports to a FINANCE user's own list — the manager's list
  // (the first OR branch below) is untouched by this rule regardless of role.
  const cutoff = user.role === Role.FINANCE ? await escalationCutoff(db) : null;

  const reports = await db.expenseReport.findMany({
    where: {
      status: ReportStatus.SUBMITTED,
      ownerId: { not: user.id },
      OR: [
        { owner: { managerId: user.id } },
        // Plan 14 (dual approval): the grand-manager (owner's manager's manager) sees
        // pending-second rows — not role-gated, same as the direct-manager branch above,
        // since resolveSecondApprovers' grand-manager branch isn't FINANCE-specific either.
        { owner: { manager: { managerId: user.id } }, firstApprovedById: { not: null } },
        ...(user.role === Role.FINANCE ? [{ owner: { managerId: null } }] : []),
        // Plan 14: FINANCE fallback for a pending-second report whose owner HAS a direct
        // manager, but that manager has no manager of their own (no grand-manager) —
        // resolveSecondApprovers' own fallback for exactly this case. Distinct from the
        // manager-less-owner branch just above, which already covers pending-second rows
        // implicitly (resolveApprovers/resolveSecondApprovers both fall back to FINANCE for
        // a manager-less owner, at either stage).
        ...(user.role === Role.FINANCE
          ? [{ owner: { manager: { managerId: null } }, firstApprovedById: { not: null } }]
          : []),
        ...(cutoff ? [{ submittedAt: { lte: cutoff } }] : []),
      ],
    },
    // paidAt/paidById are finance-facing (see getReportForUser/the reports/[id] route,
    // which gate them to FINANCE/ADMIN). A SUBMITTED report can never be paid (setReportPaid
    // requires APPROVED + exported), so this is currently unexploitable, but omit them
    // anyway to keep this list's shape consistent with the other non-finance list paths.
    omit: { paidAt: true, paidById: true },
    include: {
      receipts: { select: { total: true, homeAmount: true } },
      owner: { select: { displayName: true, email: true } },
    },
    orderBy: { submittedAt: "asc" },
  });

  // `escalated` flags FINANCE-visible rows past the escalation cutoff. NOTE: for a
  // manager-less owner, FINANCE already had decide rights via the approver fallback -
  // for those rows `escalated` marks age, not newly-granted rights. (cutoff is null for
  // non-FINANCE viewers, so this is always false for a manager's list —
  // "keep the manager's own list unchanged" per the plan). The approvals UI uses this to
  // show a "waiting Nd" marker on escalated rows without duplicating the cutoff math.
  return reports.map(({ receipts, ...report }) => ({
    ...report,
    receiptCount: receipts.length,
    total: receipts.reduce((sum, r) => sum + Number(r.homeAmount ?? r.total ?? 0), 0),
    escalated: Boolean(cutoff && report.submittedAt && report.submittedAt <= cutoff),
    // Plan 14 (dual approval): true for every viewer's row once the first approval has been
    // recorded, regardless of which OR branch matched it — the ApprovalCard badge and the
    // report/approval detail pages key off this uniformly.
    pendingSecond: report.firstApprovedById !== null,
  }));
}
