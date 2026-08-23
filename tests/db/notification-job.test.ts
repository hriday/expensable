import { describe, it, expect, vi, afterAll } from "vitest";
import { PrismaClient, ReceiptSource, ScanStatus } from "@prisma/client";

vi.mock("@/lib/sms", () => ({ sendSms: vi.fn() }));
vi.mock("@/lib/email/smtp2go", () => ({ sendEmail: vi.fn() }));

import { processSendNotificationJob } from "@/jobs/send-notification";
import { sendSms } from "@/lib/sms";
import { sendEmail } from "@/lib/email/smtp2go";
import { defaultEntityId } from "@/lib/dimensions";

const mockedSendSms = vi.mocked(sendSms);
const mockedSendEmail = vi.mocked(sendEmail);

const db = new PrismaClient();
afterAll(() => db.$disconnect());

async function mkUser(tag: string, overrides: Record<string, unknown> = {}) {
  return db.user.create({
    data: {
      entraOid: `nj-${tag}-${Date.now()}-${Math.random()}`,
      email: `${tag}-${Date.now()}-${Math.random()}@t.test`,
      displayName: tag,
      ...overrides,
    },
  });
}

async function mkReceipt(ownerId: string, overrides: Record<string, unknown> = {}) {
  return db.receipt.create({
    data: {
      ownerId,
      imagePath: "/nonexistent.jpg",
      source: ReceiptSource.SMS,
      scanStatus: ScanStatus.SCANNED,
      entityId: await defaultEntityId(),
      ...overrides,
    },
  });
}

function job(receiptId: string, overrides: Record<string, unknown> = {}) {
  return { data: { receiptId }, attemptsMade: 0, opts: { attempts: 3 }, ...overrides };
}

describe("processSendNotificationJob", () => {
  it("SMS source: sends the SCANNED sms copy to the owner's phone", async () => {
    mockedSendSms.mockClear();
    mockedSendSms.mockResolvedValue({});

    const owner = await mkUser("smsOwner", { phone: "+14165550100", phoneVerifiedAt: new Date() });
    const receipt = await mkReceipt(owner.id, {
      source: ReceiptSource.SMS,
      scanStatus: ScanStatus.SCANNED,
      merchant: "TIM HORTONS",
      total: "12.43",
      currency: "CAD",
    });

    await processSendNotificationJob(job(receipt.id));

    expect(mockedSendSms).toHaveBeenCalledTimes(1);
    const [to, body] = mockedSendSms.mock.calls[0];
    expect(to).toBe("+14165550100");
    expect(body).toMatch(/Got it — TIM HORTONS, .*CAD/);
    expect(body).toMatch(/waiting in your receipts/);
    expect(mockedSendEmail).not.toHaveBeenCalled();
  });

  it("SMS source: falls back to 'your receipt' when merchant is null", async () => {
    mockedSendSms.mockClear();
    mockedSendSms.mockResolvedValue({});

    const owner = await mkUser("smsNoMerchant", { phone: "+14165550101", phoneVerifiedAt: new Date() });
    const receipt = await mkReceipt(owner.id, {
      source: ReceiptSource.SMS,
      scanStatus: ScanStatus.SCANNED,
      merchant: null,
      total: "5.00",
      currency: "CAD",
    });

    await processSendNotificationJob(job(receipt.id));

    expect(mockedSendSms).toHaveBeenCalledTimes(1);
    const [, body] = mockedSendSms.mock.calls[0];
    expect(body).toMatch(/Got it — your receipt,/);
  });

  it("SMS source: omits the amount segment (no dangling comma) when total/currency is missing", async () => {
    mockedSendSms.mockClear();
    mockedSendSms.mockResolvedValue({});

    const owner = await mkUser("smsNoAmount", { phone: "+14165550110", phoneVerifiedAt: new Date() });
    const receipt = await mkReceipt(owner.id, {
      source: ReceiptSource.SMS,
      scanStatus: ScanStatus.SCANNED,
      merchant: "Tim Hortons",
      total: null,
      currency: null,
    });

    await processSendNotificationJob(job(receipt.id));

    expect(mockedSendSms).toHaveBeenCalledTimes(1);
    const [, body] = mockedSendSms.mock.calls[0];
    expect(body).toBe("Got it — Tim Hortons. It's waiting in your receipts.");
  });

  it("SMS source: omits the amount segment and falls back to 'your receipt' when both merchant and total are missing", async () => {
    mockedSendSms.mockClear();
    mockedSendSms.mockResolvedValue({});

    const owner = await mkUser("smsNoMerchantNoAmount", { phone: "+14165550111", phoneVerifiedAt: new Date() });
    const receipt = await mkReceipt(owner.id, {
      source: ReceiptSource.SMS,
      scanStatus: ScanStatus.SCANNED,
      merchant: null,
      total: null,
      currency: null,
    });

    await processSendNotificationJob(job(receipt.id));

    expect(mockedSendSms).toHaveBeenCalledTimes(1);
    const [, body] = mockedSendSms.mock.calls[0];
    expect(body).toBe("Got it — your receipt. It's waiting in your receipts.");
  });

  it("SMS source: uses FAILED wording for a failed scan", async () => {
    mockedSendSms.mockClear();
    mockedSendSms.mockResolvedValue({});

    const owner = await mkUser("smsFailed", { phone: "+14165550102", phoneVerifiedAt: new Date() });
    const receipt = await mkReceipt(owner.id, {
      source: ReceiptSource.SMS,
      scanStatus: ScanStatus.FAILED,
      scanError: "unreadable image",
    });

    await processSendNotificationJob(job(receipt.id));

    expect(mockedSendSms).toHaveBeenCalledTimes(1);
    const [, body] = mockedSendSms.mock.calls[0];
    expect(body).toMatch(/We couldn't read that receipt/);
    expect(body).toMatch(/enter it manually/);
  });

  it("SMS source: skips silently when the owner has no phone", async () => {
    mockedSendSms.mockClear();

    const owner = await mkUser("smsNoPhone");
    const receipt = await mkReceipt(owner.id, { source: ReceiptSource.SMS, scanStatus: ScanStatus.SCANNED, merchant: "X", total: "1.00", currency: "CAD" });

    await expect(processSendNotificationJob(job(receipt.id))).resolves.toBeUndefined();
    expect(mockedSendSms).not.toHaveBeenCalled();
  });

  it("EMAIL source: builds the SCANNED confirmation template and emails the owner", async () => {
    mockedSendEmail.mockClear();
    mockedSendEmail.mockResolvedValue({});

    const owner = await mkUser("emailOwner");
    const receipt = await mkReceipt(owner.id, {
      source: ReceiptSource.EMAIL,
      scanStatus: ScanStatus.SCANNED,
      merchant: "STARBUCKS",
      total: "8.50",
      currency: "CAD",
    });

    await processSendNotificationJob(job(receipt.id));

    expect(mockedSendEmail).toHaveBeenCalledTimes(1);
    const call = mockedSendEmail.mock.calls[0][0];
    expect(call.to).toEqual([owner.email]);
    expect(call.subject).toContain("Receipt received");
    expect(call.subject).toContain("STARBUCKS");
    expect(call.html).toContain(receipt.id);
    expect(mockedSendSms).not.toHaveBeenCalled();
  });

  it("EMAIL source: uses FAILED wording/subject for a failed scan", async () => {
    mockedSendEmail.mockClear();
    mockedSendEmail.mockResolvedValue({});

    const owner = await mkUser("emailFailed");
    const receipt = await mkReceipt(owner.id, { source: ReceiptSource.EMAIL, scanStatus: ScanStatus.FAILED, scanError: "bad scan" });

    await processSendNotificationJob(job(receipt.id));

    expect(mockedSendEmail).toHaveBeenCalledTimes(1);
    const call = mockedSendEmail.mock.calls[0][0];
    expect(call.text).toMatch(/couldn't read that receipt/);
  });

  it("WEB source: no-ops (no sms, no email)", async () => {
    mockedSendSms.mockClear();
    mockedSendEmail.mockClear();

    const owner = await mkUser("webOwner", { phone: "+14165550103", phoneVerifiedAt: new Date() });
    const receipt = await mkReceipt(owner.id, { source: ReceiptSource.WEB, scanStatus: ScanStatus.SCANNED, merchant: "Y", total: "2.00", currency: "CAD" });

    await processSendNotificationJob(job(receipt.id));

    expect(mockedSendSms).not.toHaveBeenCalled();
    expect(mockedSendEmail).not.toHaveBeenCalled();
  });

  it("writes a notification.failed audit and rethrows on the final attempt", async () => {
    mockedSendSms.mockClear();
    mockedSendSms.mockRejectedValue(new Error("twilio down"));

    const owner = await mkUser("smsFinalFail", { phone: "+14165550104", phoneVerifiedAt: new Date() });
    const receipt = await mkReceipt(owner.id, { source: ReceiptSource.SMS, scanStatus: ScanStatus.SCANNED, merchant: "Z", total: "3.00", currency: "CAD" });

    await expect(processSendNotificationJob(job(receipt.id, { attemptsMade: 2, opts: { attempts: 3 } }))).rejects.toThrow(/twilio down/);

    const audit = await db.auditLog.findFirst({
      where: { targetType: "Receipt", targetId: receipt.id, action: "notification.failed" },
    });
    expect(audit).not.toBeNull();
    expect(audit?.detail).toMatchObject({ error: expect.stringContaining("twilio down") });
  });

  it("rethrows without writing an audit on a non-final attempt", async () => {
    mockedSendSms.mockClear();
    mockedSendSms.mockRejectedValue(new Error("twilio down"));

    const owner = await mkUser("smsRetryFail", { phone: "+14165550105", phoneVerifiedAt: new Date() });
    const receipt = await mkReceipt(owner.id, { source: ReceiptSource.SMS, scanStatus: ScanStatus.SCANNED, merchant: "Z", total: "3.00", currency: "CAD" });

    await expect(processSendNotificationJob(job(receipt.id, { attemptsMade: 0, opts: { attempts: 3 } }))).rejects.toThrow(/twilio down/);

    const audit = await db.auditLog.findFirst({
      where: { targetType: "Receipt", targetId: receipt.id, action: "notification.failed" },
    });
    expect(audit).toBeNull();
  });
});
