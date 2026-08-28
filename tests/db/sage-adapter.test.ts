import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";
import { buildAdapter } from "@/lib/integrations/sage/adapter";
import { getSettings } from "@/lib/settings";
import type { ExportContext } from "@/lib/export/adapter";
import type { SageClient } from "@/lib/integrations/sage/client";
import { deriveExternalId, type SageLiveConfig } from "@/lib/integrations/sage/mapping";

const prisma = new PrismaClient();

beforeEach(async () => {
  // Cross-file isolation: another db-suite file (sage.test.ts) can leave a custom
  // exportConfig["sage-intacct"].billNoTemplate behind, which getSettings() here would
  // otherwise inherit regardless of run order — clear it before every test reads settings.
  await prisma.appSetting.deleteMany({ where: { key: { in: ["exportConfig", "activeExportTarget"] } } });
});

afterAll(async () => {
  // Cross-file isolation lesson from the Xero branch: never leave exportConfig/
  // activeExportTarget rows behind — a leaked exportConfig broke admin-categories.test.ts.
  await prisma.appSetting.deleteMany({ where: { key: { in: ["exportConfig", "activeExportTarget"] } } });
  await prisma.$disconnect();
});

// Honors Sage's real idempotency contract: a createBill whose externalid was already seen
// returns the SAME recordNo (findBillByExternalId is what the adapter itself queries first, so
// this map only needs to back that lookup + hand out fresh record numbers on a genuine create).
function fakeClient(over: Partial<SageClient> = {}): SageClient {
  const created = new Map<string, { recordNo: string }>();
  let nextRecordNo = 554;
  return {
    createBill: vi.fn(async (input) => {
      nextRecordNo += 1;
      const bill = { recordNo: String(nextRecordNo) };
      created.set(input.externalId, bill);
      return bill;
    }),
    reverseBill: vi.fn(async () => {}),
    findBillByExternalId: vi.fn(async (externalId: string) => created.get(externalId) ?? null),
    findVendorId: vi.fn(async (id: string) => id), // per-employee resolves by name
    ...over,
  };
}

async function mkUser(tag: string) {
  // EMPLOYEE (not FINANCE/ADMIN) so these fixtures never enter the shared-DB approver pool
  // that other db-suite tests assert exact counts on — the adapter's SoD guard compares
  // ownerId to actorId and is role-agnostic.
  return prisma.user.create({
    data: {
      email: `sage-adapter-${tag}-${Date.now()}-${Math.random()}@sage.test`,
      displayName: tag,
      role: Role.EMPLOYEE,
    },
  });
}

async function ensureConnection(realmId = "R-SAGE") {
  await prisma.accountingConnection.deleteMany({ where: { provider: "sage" } });
  await prisma.accountingConnection.create({
    data: {
      provider: "sage",
      realmId,
      accessToken: JSON.stringify({ userId: "u", userPassword: "p" }),
      refreshToken: "y",
      accessExpiresAt: new Date(Date.now() + 3600e3),
      status: "connected",
    },
  });
}

async function mkApprovedReportWithReceipt(glCode: string | null, ownerTag = "owner") {
  const owner = await mkUser(ownerTag);
  const category = glCode
    ? await prisma.category.create({
        data: { name: `sage-cat-${Date.now()}-${Math.random()}`, description: "d", glCode },
      })
    : null;
  const entity = await prisma.entity.create({
    data: { name: `sage-ent-${Date.now()}-${Math.random()}`, code: `E${Math.floor(Math.random() * 1e6)}`, active: true },
  });
  const report = await prisma.expenseReport.create({
    data: {
      name: `Sage Report ${Math.random()}`,
      ownerId: owner.id,
      status: ReportStatus.APPROVED,
      decidedAt: new Date("2031-08-01T00:00:00.000Z"),
    },
  });
  await prisma.receipt.create({
    data: {
      imagePath: "/nonexistent.jpg",
      source: ReceiptSource.WEB,
      ownerId: owner.id,
      entityId: entity.id,
      reportId: report.id,
      categoryId: category?.id,
      merchant: "Acme Co",
      reason: "Client dinner",
      currency: "CAD",
      total: "100.00",
      homeAmount: "100.00",
      purchaseDate: new Date("2031-08-01T00:00:00.000Z"),
    },
  });
  return { owner, report };
}

async function baseCtx(
  actorId: string,
  opts: { reexport?: boolean; config?: SageLiveConfig; homeCurrency?: string } = {},
): Promise<ExportContext> {
  return {
    // Pin homeCurrency to CAD so this file is deterministic regardless of any homeCurrency
    // another db-suite file left in the shared AppSetting table (the v1 base-currency guard) —
    // overridable per-test for the CAD-guard case.
    settings: { ...(await getSettings()), homeCurrency: opts.homeCurrency ?? "CAD" },
    config: opts.config ?? ({ payeeMode: "per-employee" } satisfies SageLiveConfig),
    actorId,
    reexport: opts.reexport ?? false,
    targetId: "sage-intacct-live",
  };
}

describe("sageIntacctLiveAdapter.post", () => {
  it("happy path: per-employee vendor resolved, createBill called, ref + exportedAt + audit written", async () => {
    await ensureConnection();
    const { owner, report } = await mkApprovedReportWithReceipt("6000");
    const actor = await mkUser("actor");
    const client = fakeClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await baseCtx(actor.id));

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ reportId: report.id, ok: true, externalId: "555" });

    expect(client.createBill).toHaveBeenCalledTimes(1);
    const createArgs = vi.mocked(client.createBill).mock.calls[0][0];
    expect(createArgs.externalId).toBe(deriveExternalId(report.id, 0));
    expect(createArgs.billNo).toMatch(/^\d{8}-\d{3}-EXP$/);
    expect(createArgs.action).toBe("Submit");
    expect(createArgs.vendorId).toBe(owner.displayName);

    const ref = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "sage", subGroup: "" } },
    });
    expect(ref).not.toBeNull();
    expect(ref!.externalId).toBe("555");
    expect(ref!.externalType).toBe("APBILL");
    expect(ref!.status).toBe("posted");
    expect(ref!.postedById).toBe(actor.id);
    expect(ref!.realmId).toBe("R-SAGE");

    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();

    const audits = await prisma.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.sage_post" },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(actor.id);
    expect(audits[0].detail).toMatchObject({ externalId: "555" });
  });

  it("self-dealing: rejects a report owned by the actor, no createBill, no ref, exportedAt null", async () => {
    await ensureConnection();
    const { owner, report } = await mkApprovedReportWithReceipt("6000");
    const client = fakeClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await baseCtx(owner.id));

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/cannot export your own report/);
    expect(client.createBill).not.toHaveBeenCalled();

    const ref = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "sage", subGroup: "" } },
    });
    expect(ref).toBeNull();
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).toBeNull();
  });

  it("already-exported: a report with an existing ref is not re-posted", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReportWithReceipt("6000");
    const actor = await mkUser("actor");
    await prisma.accountingExportRef.create({
      data: {
        reportId: report.id,
        provider: "sage",
        realmId: "R-SAGE",
        externalId: "999",
        externalType: "APBILL",
        syncToken: "",
        status: "posted",
        postedById: actor.id,
      },
    });
    const client = fakeClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await baseCtx(actor.id));

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/already exported/);
    expect(client.createBill).not.toHaveBeenCalled();
  });

  it("idempotent adopt: findBillByExternalId hit means no createBill and the found recordNo is adopted", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReportWithReceipt("6000");
    const actor = await mkUser("actor");
    const client = fakeClient({ findBillByExternalId: vi.fn(async () => ({ recordNo: "999" })) });
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await baseCtx(actor.id));

    expect(client.createBill).not.toHaveBeenCalled();
    expect(results[0]).toMatchObject({ ok: true, externalId: "999" });

    const ref = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "sage", subGroup: "" } },
    });
    expect(ref).not.toBeNull();
    expect(ref!.externalId).toBe("999");
  });

  it("CAD guard: a non-CAD home currency rejects the report and never calls createBill", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReportWithReceipt("6000");
    const actor = await mkUser("actor");
    const client = fakeClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await baseCtx(actor.id, { homeCurrency: "USD" }));

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/CAD/);
    expect(client.createBill).not.toHaveBeenCalled();
  });
});

describe("sageIntacctLiveAdapter.void", () => {
  it("void-to-redo: reverses, deletes the ref, unsets exportedAt, audits, and a re-post uses a fresh externalId", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReportWithReceipt("6000");
    const actor = await mkUser("actor");
    const client = fakeClient();
    const adapter = buildAdapter(async () => client);

    const first = await adapter.post([report.id], await baseCtx(actor.id));
    expect(first[0].ok).toBe(true);
    const firstExternalId = vi.mocked(client.createBill).mock.calls[0][0].externalId;

    const ref = await prisma.accountingExportRef.findUniqueOrThrow({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "sage", subGroup: "" } },
    });

    await adapter.void(report.id, await baseCtx(actor.id));

    expect(client.reverseBill).toHaveBeenCalledWith(ref.externalId, expect.any(Date));

    const afterVoid = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "sage", subGroup: "" } },
    });
    expect(afterVoid).toBeNull();
    const afterVoidReport = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(afterVoidReport.exportedAt).toBeNull();

    const voidAudits = await prisma.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.sage_void" },
    });
    expect(voidAudits).toHaveLength(1);

    // Re-post: generation incremented (one prior void) → a DIFFERENT externalId → a fresh bill.
    const second = await adapter.post([report.id], await baseCtx(actor.id));
    expect(second[0].ok).toBe(true);
    const secondExternalId = vi.mocked(client.createBill).mock.calls[1][0].externalId;
    expect(secondExternalId).not.toBe(firstExternalId);
    expect(client.createBill).toHaveBeenCalledTimes(2);

    const newRef = await prisma.accountingExportRef.findUniqueOrThrow({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "sage", subGroup: "" } },
    });
    expect(newRef.status).toBe("posted");
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();
  });

  it("self-dealing: a user cannot void their OWN report — no reverseBill, ref untouched", async () => {
    await ensureConnection();
    const { owner, report } = await mkApprovedReportWithReceipt("6000");
    const actor = await mkUser("actor");
    const client = fakeClient();
    const adapter = buildAdapter(async () => client);

    // Posted by someone else (post has its own self-dealing guard, so the owner can't post it).
    await adapter.post([report.id], await baseCtx(actor.id));
    const before = await prisma.accountingExportRef.findUniqueOrThrow({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "sage", subGroup: "" } },
    });

    await expect(adapter.void(report.id, await baseCtx(owner.id))).rejects.toThrow(/cannot void your own report/);

    expect(client.reverseBill).not.toHaveBeenCalled();
    const after = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "sage", subGroup: "" } },
    });
    expect(after).not.toBeNull();
    expect(after!.externalId).toBe(before.externalId);
    expect(after!.status).toBe("posted");
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();

    const voidAudits = await prisma.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.sage_void" },
    });
    expect(voidAudits).toHaveLength(0);
  });
});
