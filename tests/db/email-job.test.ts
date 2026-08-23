import { describe, it, expect, vi, afterAll } from "vitest";
import { PrismaClient, ReportStatus, Role } from "@prisma/client";

vi.mock("@/lib/email/smtp2go", () => ({ sendEmail: vi.fn() }));

import { processSendEmailJob } from "@/jobs/send-email";
import { sendEmail } from "@/lib/email/smtp2go";

const mockedSendEmail = vi.mocked(sendEmail);

const db = new PrismaClient();
afterAll(() => db.$disconnect());

// NOTE: resetting the mock in a `beforeEach` hook (a separate tick from the test body)
// trips a spurious unhandled-rejection misattribution against `.rejects.toThrow()` in
// this vitest version. Clearing synchronously at the top of each test body, right before
// setting that test's implementation, avoids it.

async function mkUser(tag: string, overrides: Record<string, unknown> = {}) {
  return db.user.create({
    data: {
      entraOid: `ej-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@t.test`,
      displayName: tag,
      ...overrides,
    },
  });
}

describe("processSendEmailJob", () => {
  it("writes an email.failed audit and rethrows on the final attempt", async () => {
    mockedSendEmail.mockClear();
    mockedSendEmail.mockRejectedValue(new Error("smtp2go down"));

    const manager = await mkUser("mgrFinal");
    const owner = await mkUser("ownerFinal", { managerId: manager.id });
    const report = await db.expenseReport.create({
      data: { name: "Failing Report", ownerId: owner.id, status: ReportStatus.SUBMITTED },
    });

    const job = { data: { kind: "report-submitted" as const, reportId: report.id }, attemptsMade: 4, opts: { attempts: 5 } };

    await expect(processSendEmailJob(job)).rejects.toThrow(/smtp2go down/);

    const audit = await db.auditLog.findFirst({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "email.failed" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.detail).toMatchObject({
      to: [manager.email],
      subject: expect.stringContaining("Failing Report"),
      error: expect.stringContaining("smtp2go down"),
    });
  });

  it("rethrows without writing an audit on a non-final attempt", async () => {
    mockedSendEmail.mockClear();
    mockedSendEmail.mockRejectedValue(new Error("smtp2go down"));

    const manager = await mkUser("mgrRetry");
    const owner = await mkUser("ownerRetry", { managerId: manager.id });
    const report = await db.expenseReport.create({
      data: { name: "Retrying Report", ownerId: owner.id, status: ReportStatus.SUBMITTED },
    });

    const job = { data: { kind: "report-submitted" as const, reportId: report.id }, attemptsMade: 0, opts: { attempts: 5 } };

    await expect(processSendEmailJob(job)).rejects.toThrow(/smtp2go down/);

    const audit = await db.auditLog.findFirst({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "email.failed" },
    });
    expect(audit).toBeNull();
  });

  it("excludes the owner from the recipient list and greeting when the owner is also a resolvable approver", async () => {
    // resolveApprovers falls back to "every FINANCE user" for a manager-less owner. If
    // the owner is themself FINANCE, they'd otherwise appear in their own "report
    // submitted, please approve" recipient list and greeting.
    mockedSendEmail.mockClear();
    mockedSendEmail.mockResolvedValue({});

    await db.user.deleteMany({ where: { role: Role.FINANCE } });
    const owner = await mkUser("ownerSelfApprover", { role: Role.FINANCE });
    const otherFinance = await mkUser("otherFinanceApprover", { role: Role.FINANCE });
    const report = await db.expenseReport.create({
      data: { name: "SelfApproverReport", ownerId: owner.id, status: ReportStatus.SUBMITTED },
    });

    const job = {
      data: { kind: "report-submitted" as const, reportId: report.id },
      attemptsMade: 0,
      opts: { attempts: 5 },
    };

    await processSendEmailJob(job);

    expect(mockedSendEmail).toHaveBeenCalledTimes(1);
    const call = mockedSendEmail.mock.calls[0][0];
    expect(call.to).toEqual([otherFinance.email]);
    expect(call.to).not.toContain(owner.email);

    // Demote/unlink so this FINANCE-role owner doesn't trip a blanket
    // `deleteMany({ role: FINANCE })` elsewhere in this shared test database.
    await db.expenseReport.deleteMany({ where: { ownerId: owner.id } });
    await db.user.update({ where: { id: owner.id }, data: { role: Role.EMPLOYEE } });
  });

  it("throws 'no approvers resolvable at send time' when the owner is the only (self) approver", async () => {
    mockedSendEmail.mockClear();
    mockedSendEmail.mockResolvedValue({});

    await db.user.deleteMany({ where: { role: Role.FINANCE } });
    const owner = await mkUser("ownerSoleSelfApprover", { role: Role.FINANCE });
    const report = await db.expenseReport.create({
      data: { name: "SoleSelfApproverReport", ownerId: owner.id, status: ReportStatus.SUBMITTED },
    });

    const job = {
      data: { kind: "report-submitted" as const, reportId: report.id },
      attemptsMade: 4,
      opts: { attempts: 5 },
    };

    await expect(processSendEmailJob(job)).rejects.toThrow(/no approvers resolvable at send time/);
    expect(mockedSendEmail).not.toHaveBeenCalled();

    await db.expenseReport.deleteMany({ where: { ownerId: owner.id } });
    await db.user.update({ where: { id: owner.id }, data: { role: Role.EMPLOYEE } });
  });

  it("on success (report-decided), emails the owner and writes no audit", async () => {
    mockedSendEmail.mockClear();
    mockedSendEmail.mockResolvedValue({});

    const owner = await mkUser("ownerDecided");
    const report = await db.expenseReport.create({
      data: { name: "Decided Report", ownerId: owner.id, status: ReportStatus.APPROVED, approverComment: "Looks good" },
    });

    const job = { data: { kind: "report-decided" as const, reportId: report.id }, attemptsMade: 0, opts: { attempts: 5 } };

    await processSendEmailJob(job);

    expect(mockedSendEmail).toHaveBeenCalledTimes(1);
    const call = mockedSendEmail.mock.calls[0][0];
    expect(call.to).toEqual([owner.email]);
    expect(call.subject).toContain("Decided Report");

    const audit = await db.auditLog.findFirst({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "email.failed" },
    });
    expect(audit).toBeNull();
  });
});
