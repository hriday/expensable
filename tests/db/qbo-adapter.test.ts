import { describe, it, expect, afterAll, vi } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";
import { buildAdapter } from "@/lib/integrations/quickbooks/adapter";
import { getSettings } from "@/lib/settings";
import type { ExportContext } from "@/lib/export/adapter";
import type { QboAccount, QboBill, QboClient } from "@/lib/integrations/quickbooks/client";
import { deriveRequestId, type QboLiveConfig } from "@/lib/integrations/quickbooks/mapping";

const prisma = new PrismaClient();
afterAll(async () => {
  await prisma.$disconnect();
});

const ACCOUNTS: QboAccount[] = [{ id: "acc-1", acctNum: "6000", name: "Meals" }];

// A mock QboClient that honors requestid the way Intuit does: a create-bill with a requestid
// already seen returns the SAME Bill (no new record), so a retried create is naturally
// deduplicated. `createdBills` is keyed by requestid so the test can assert exactly one
// distinct Bill was ever created across any number of createBill() calls.
function makeMockClient(overrides: Partial<QboClient> = {}) {
  const createdBills = new Map<string, QboBill>();
  let nextId = 41;
  const client: QboClient = {
    queryAccounts: vi.fn(async () => ACCOUNTS),
    findVendor: vi.fn(async () => null),
    createVendor: vi.fn(async (displayName: string) => ({ id: "vend-1", displayName })),
    createBill: vi.fn(async (_bill, requestId: string) => {
      const seen = createdBills.get(requestId);
      if (seen) return seen;
      nextId += 1;
      const bill: QboBill = { id: String(nextId), syncToken: "0" };
      createdBills.set(requestId, bill);
      return bill;
    }),
    deleteBill: vi.fn(async () => {}),
    ...overrides,
  };
  return { client, createdBills };
}

async function mkUser(tag: string) {
  // EMPLOYEE (not FINANCE/ADMIN) so these fixtures never enter the shared-DB approver pool
  // that resolveApprovers / email-job / submit / dual-approval tests assert exact counts on —
  // the adapter's SoD guard compares ownerId to actorId and is role-agnostic.
  return prisma.user.create({
    data: {
      email: `qbo-adapter-${tag}-${Date.now()}-${Math.random()}@qbo.test`,
      displayName: tag,
      role: Role.EMPLOYEE,
    },
  });
}

async function ensureConnection(realmId = "R-QBO") {
  await prisma.accountingConnection.deleteMany({ where: { provider: "quickbooks" } });
  await prisma.accountingConnection.create({
    data: {
      provider: "quickbooks",
      realmId,
      accessToken: "x",
      refreshToken: "y",
      accessExpiresAt: new Date(Date.now() + 3600e3),
      status: "connected",
    },
  });
}

async function mkApprovedReport(glCode: string | null, ownerTag = "owner") {
  const owner = await mkUser(ownerTag);
  const category = glCode
    ? await prisma.category.create({
        data: { name: `qbo-cat-${Date.now()}-${Math.random()}`, description: "d", glCode },
      })
    : null;
  const entity = await prisma.entity.create({
    data: { name: `qbo-ent-${Date.now()}-${Math.random()}`, code: `E${Math.floor(Math.random() * 1e6)}`, active: true },
  });
  const report = await prisma.expenseReport.create({
    data: {
      name: `QBO Report ${Math.random()}`,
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

async function ctxFor(actorId: string, opts: { reexport?: boolean; config?: QboLiveConfig; homeCurrency?: string } = {}): Promise<ExportContext> {
  return {
    // Pin homeCurrency (default CAD) so this file is deterministic regardless of any homeCurrency
    // another db-suite file left in the shared AppSetting table; overridable per-test to exercise
    // the home-currency export.
    settings: { ...(await getSettings()), homeCurrency: opts.homeCurrency ?? "CAD" },
    config: opts.config ?? ({ payeeMode: "single", singleVendorId: "42" } satisfies QboLiveConfig),
    actorId,
    reexport: opts.reexport ?? false,
    targetId: "quickbooks-online",
  };
}

describe("quickbooksOnlineAdapter.post", () => {
  it("happy path: creates a Bill and writes ref + exportedAt + audit in one transaction", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    const { client, createdBills } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await ctxFor(actor.id));

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ reportId: report.id, ok: true, externalId: "42" });
    expect(createdBills.size).toBe(1);

    const ref = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "quickbooks", subGroup: "" } },
    });
    expect(ref).not.toBeNull();
    expect(ref!.externalId).toBe("42");
    expect(ref!.externalType).toBe("Bill");
    expect(ref!.status).toBe("posted");
    expect(ref!.postedById).toBe(actor.id);
    expect(ref!.realmId).toBe("R-QBO");

    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();

    const audits = await prisma.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.quickbooks_post" },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(actor.id);
    expect(audits[0].detail).toMatchObject({ externalId: "42" });
  });

  it("posts in the org's home currency — a non-CAD home currency no longer rejects", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    const { client } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await ctxFor(actor.id, { homeCurrency: "EUR" }));

    expect(results[0].ok).toBe(true);
    const bill = vi.mocked(client.createBill).mock.calls[0][0] as { CurrencyRef: { value: string } };
    expect(bill.CurrencyRef.value).toBe("EUR");
  });

  it("self-dealing: rejects a report owned by the actor, no Bill, no ref, exportedAt null", async () => {
    await ensureConnection();
    const { owner, report } = await mkApprovedReport("6000");
    const { client, createdBills } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await ctxFor(owner.id));

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/cannot export your own report/);
    expect(createdBills.size).toBe(0);
    expect(client.createBill).not.toHaveBeenCalled();

    const ref = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "quickbooks", subGroup: "" } },
    });
    expect(ref).toBeNull();
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).toBeNull();
  });

  it("already-posted: a report with an existing ref is not re-posted (no second createBill)", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    await prisma.accountingExportRef.create({
      data: {
        reportId: report.id,
        provider: "quickbooks",
        realmId: "R-QBO",
        externalId: "999",
        externalType: "Bill",
        syncToken: "3",
        status: "posted",
        postedById: actor.id,
      },
    });
    const { client } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await ctxFor(actor.id));

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/already exported/);
    expect(client.createBill).not.toHaveBeenCalled();
  });

  it("fail-closed: an unmapped glCode fails the report and createBill is never called", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("9999"); // not in ACCOUNTS
    const actor = await mkUser("actor");
    const { client } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await ctxFor(actor.id));

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/mapping failed|unmatched glCode/);
    expect(client.createBill).not.toHaveBeenCalled();

    const ref = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "quickbooks", subGroup: "" } },
    });
    expect(ref).toBeNull();
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).toBeNull();
  });

  it("idempotency: crash after create — a re-post reuses the same Bill (requestid) and saves the ref once", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    const { client, createdBills } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    // Simulate "crash after create": a prior attempt already created the Bill in QBO (its
    // requestid is now on record) but crashed before writing the ref — so our side has NO ref
    // and exportedAt is still null. Prime the mock exactly as that first attempt would have.
    const primed = await client.createBill({}, deriveRequestId(report.id, 0));
    expect(primed.id).toBe("42");
    expect(createdBills.size).toBe(1);
    expect(
      await prisma.accountingExportRef.findUnique({
        where: { reportId_provider_subGroup: { reportId: report.id, provider: "quickbooks", subGroup: "" } },
      })
    ).toBeNull();
    expect((await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } })).exportedAt).toBeNull();

    // Re-post after the crash: same requestid → the mock returns the SAME Bill (no new record),
    // and the ref is now saved. No duplicate Bill, no duplicate ref.
    const results = await adapter.post([report.id], await ctxFor(actor.id));
    expect(results[0]).toMatchObject({ ok: true, externalId: "42" });
    expect(createdBills.size).toBe(1); // still exactly one distinct Bill — no duplicate create

    const ref = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "quickbooks", subGroup: "" } },
    });
    expect(ref).not.toBeNull();
    expect(ref!.externalId).toBe("42");
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();
  });
});

describe("quickbooksOnlineAdapter.void", () => {
  it("deletes the Bill (id, syncToken), removes the ref, unsets exportedAt, audits", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    const { client } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    await adapter.post([report.id], await ctxFor(actor.id));
    const ref = await prisma.accountingExportRef.findUniqueOrThrow({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "quickbooks", subGroup: "" } },
    });

    await adapter.void(report.id, await ctxFor(actor.id));

    expect(client.deleteBill).toHaveBeenCalledWith(ref.externalId, ref.syncToken);

    const after = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "quickbooks", subGroup: "" } },
    });
    expect(after).toBeNull();
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).toBeNull();

    const audits = await prisma.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.quickbooks_void" },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(actor.id);
  });

  it("void-to-redo: a re-post after a void uses a fresh requestid and creates a NEW Bill + ref", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    const { client, createdBills } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    // First post → Bill 42 (generation 0, no prior voids).
    const first = await adapter.post([report.id], await ctxFor(actor.id));
    expect(first[0]).toMatchObject({ ok: true, externalId: "42" });

    // Void it — the report now has one report.quickbooks_void audit row.
    await adapter.void(report.id, await ctxFor(actor.id));

    // Re-post → generation 1 → DIFFERENT requestid → a brand-new Bill (43), not the deleted one.
    const second = await adapter.post([report.id], await ctxFor(actor.id));
    expect(second[0].ok).toBe(true);
    expect(second[0].externalId).toBe("43");
    expect(second[0].externalId).not.toBe(first[0].externalId);
    expect(createdBills.size).toBe(2); // two DISTINCT Bills created across the two generations

    // The two createBill calls used different requestids (the whole point of the generation).
    const requestIds = vi.mocked(client.createBill).mock.calls.map((c) => c[1]);
    expect(requestIds).toHaveLength(2);
    expect(requestIds[0]).not.toBe(requestIds[1]);

    // A fresh, single ref pointing at the new Bill; exportedAt re-stamped.
    const ref = await prisma.accountingExportRef.findUniqueOrThrow({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "quickbooks", subGroup: "" } },
    });
    expect(ref.externalId).toBe("43");
    expect(ref.status).toBe("posted");
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();
  });

  it("self-dealing: a user cannot void their OWN report — no deleteBill, ref + exportedAt unchanged", async () => {
    await ensureConnection();
    const { owner, report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    const { client } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    // Posted by someone else (post has its own self-dealing guard, so the owner can't post it).
    await adapter.post([report.id], await ctxFor(actor.id));
    const before = await prisma.accountingExportRef.findUniqueOrThrow({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "quickbooks", subGroup: "" } },
    });

    // The OWNER tries to void their own report → rejected, nothing touched.
    await expect(adapter.void(report.id, await ctxFor(owner.id))).rejects.toThrow(/cannot void your own report/);

    expect(client.deleteBill).not.toHaveBeenCalled();
    const after = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "quickbooks", subGroup: "" } },
    });
    expect(after).not.toBeNull();
    expect(after!.externalId).toBe(before.externalId);
    expect(after!.status).toBe("posted");
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();

    // Sanity: no void audit row was written.
    const voidAudits = await prisma.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.quickbooks_void" },
    });
    expect(voidAudits).toHaveLength(0);
  });
});

describe("quickbooksOnlineAdapter.validateConfig", () => {
  it("requires payeeMode and, in single mode, singleVendorId", () => {
    const { client } = makeMockClient();
    const adapter = buildAdapter(async () => client);
    expect(() => adapter.validateConfig({})).toThrow(/payeeMode/);
    expect(() => adapter.validateConfig({ payeeMode: "single" })).toThrow(/singleVendorId/);
    expect(() => adapter.validateConfig({ payeeMode: "single", singleVendorId: "42" })).not.toThrow();
    expect(() => adapter.validateConfig({ payeeMode: "per-employee" })).not.toThrow();
    expect(() => adapter.validateConfig({ payeeMode: "per-employee", accountOverrides: { "6000": "acc-1" } })).not.toThrow();
    expect(() => adapter.validateConfig({ payeeMode: "per-employee", accountOverrides: { "6000": 5 } })).toThrow(/accountOverrides/);
  });
});
