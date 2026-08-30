import { describe, it, expect, afterAll, vi } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";
import { buildAdapter } from "@/lib/integrations/xero/adapter";
import { getSettings } from "@/lib/settings";
import type { ExportContext } from "@/lib/export/adapter";
import type { XeroAccount, XeroInvoice, XeroClient } from "@/lib/integrations/xero/client";
import { deriveIdempotencyKey, type XeroLiveConfig } from "@/lib/integrations/xero/mapping";

const prisma = new PrismaClient();
afterAll(async () => {
  await prisma.$disconnect();
});

const ACCOUNTS: XeroAccount[] = [{ code: "6000", name: "Meals" }];

// A mock XeroClient that honors the Idempotency-Key the way Xero does: a create-invoice with a
// key already seen returns the SAME Invoice (no new record), so a retried create is naturally
// deduplicated. `createdInvoices` is keyed by idempotencyKey so the test can assert exactly one
// distinct Invoice was ever created across any number of createInvoice() calls.
function makeMockClient(overrides: Partial<XeroClient> = {}) {
  const createdInvoices = new Map<string, XeroInvoice>();
  let nextId = 41;
  const client: XeroClient = {
    getConnections: vi.fn(async () => []),
    queryAccounts: vi.fn(async () => ACCOUNTS),
    findContact: vi.fn(async () => null),
    createContact: vi.fn(async () => ({ contactId: "contact-1" })),
    createInvoice: vi.fn(async (_invoice, idempotencyKey: string) => {
      const seen = createdInvoices.get(idempotencyKey);
      if (seen) return seen;
      nextId += 1;
      const invoice: XeroInvoice = { invoiceId: String(nextId) };
      createdInvoices.set(idempotencyKey, invoice);
      return invoice;
    }),
    voidInvoice: vi.fn(async () => {}),
    refreshIfNeeded: vi.fn(async () => {}),
    ...overrides,
  };
  return { client, createdInvoices };
}

async function mkUser(tag: string) {
  // EMPLOYEE (not FINANCE/ADMIN) so these fixtures never enter the shared-DB approver pool
  // that resolveApprovers / email-job / submit / dual-approval tests assert exact counts on —
  // the adapter's SoD guard compares ownerId to actorId and is role-agnostic.
  return prisma.user.create({
    data: {
      email: `xero-adapter-${tag}-${Date.now()}-${Math.random()}@xero.test`,
      displayName: tag,
      role: Role.EMPLOYEE,
    },
  });
}

async function ensureConnection(realmId = "R-XERO") {
  await prisma.accountingConnection.deleteMany({ where: { provider: "xero" } });
  await prisma.accountingConnection.create({
    data: {
      provider: "xero",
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
        data: { name: `xero-cat-${Date.now()}-${Math.random()}`, description: "d", glCode },
      })
    : null;
  const entity = await prisma.entity.create({
    data: { name: `xero-ent-${Date.now()}-${Math.random()}`, code: `E${Math.floor(Math.random() * 1e6)}`, active: true },
  });
  const report = await prisma.expenseReport.create({
    data: {
      name: `Xero Report ${Math.random()}`,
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

async function ctxFor(actorId: string, opts: { reexport?: boolean; config?: XeroLiveConfig; homeCurrency?: string } = {}): Promise<ExportContext> {
  return {
    // Pin homeCurrency (default CAD) so this file is deterministic regardless of any homeCurrency
    // another db-suite file left in the shared AppSetting table; overridable per-test to exercise
    // the home-currency export.
    settings: { ...(await getSettings()), homeCurrency: opts.homeCurrency ?? "CAD" },
    config: opts.config ?? ({ payeeMode: "single", singleContactId: "42" } satisfies XeroLiveConfig),
    actorId,
    reexport: opts.reexport ?? false,
    targetId: "xero-online",
  };
}

describe("xeroOnlineAdapter.post", () => {
  it("happy path: creates an Invoice and writes ref + exportedAt + audit in one transaction", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    const { client, createdInvoices } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await ctxFor(actor.id));

    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ reportId: report.id, ok: true, externalId: "42" });
    expect(createdInvoices.size).toBe(1);

    const ref = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "xero", subGroup: "" } },
    });
    expect(ref).not.toBeNull();
    expect(ref!.externalId).toBe("42");
    expect(ref!.externalType).toBe("ACCPAY");
    expect(ref!.status).toBe("posted");
    expect(ref!.postedById).toBe(actor.id);
    expect(ref!.realmId).toBe("R-XERO");

    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();

    const audits = await prisma.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.xero_post" },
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
    const invoice = vi.mocked(client.createInvoice).mock.calls[0][0] as { CurrencyCode: string };
    expect(invoice.CurrencyCode).toBe("EUR");
  });

  it("self-dealing: rejects a report owned by the actor, no Invoice, no ref, exportedAt null", async () => {
    await ensureConnection();
    const { owner, report } = await mkApprovedReport("6000");
    const { client, createdInvoices } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await ctxFor(owner.id));

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/cannot export your own report/);
    expect(createdInvoices.size).toBe(0);
    expect(client.createInvoice).not.toHaveBeenCalled();

    const ref = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "xero", subGroup: "" } },
    });
    expect(ref).toBeNull();
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).toBeNull();
  });

  it("already-posted: a report with an existing ref is not re-posted (no second createInvoice)", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    await prisma.accountingExportRef.create({
      data: {
        reportId: report.id,
        provider: "xero",
        realmId: "R-XERO",
        externalId: "999",
        externalType: "ACCPAY",
        syncToken: "",
        status: "posted",
        postedById: actor.id,
      },
    });
    const { client } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await ctxFor(actor.id));

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/already exported/);
    expect(client.createInvoice).not.toHaveBeenCalled();
  });

  it("fail-closed: an unmapped glCode fails the report and createInvoice is never called", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("9999"); // not in ACCOUNTS
    const actor = await mkUser("actor");
    const { client } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    const results = await adapter.post([report.id], await ctxFor(actor.id));

    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/mapping failed|unmatched glCode/);
    expect(client.createInvoice).not.toHaveBeenCalled();

    const ref = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "xero", subGroup: "" } },
    });
    expect(ref).toBeNull();
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).toBeNull();
  });

  it("idempotency: crash after create — a re-post reuses the same Invoice (key) and saves the ref once", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    const { client, createdInvoices } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    // Simulate "crash after create": a prior attempt already created the Invoice in Xero (its
    // Idempotency-Key is now on record) but crashed before writing the ref — so our side has NO
    // ref and exportedAt is still null. Prime the mock exactly as that first attempt would have.
    const primed = await client.createInvoice({}, deriveIdempotencyKey(report.id, 0));
    expect(primed.invoiceId).toBe("42");
    expect(createdInvoices.size).toBe(1);
    expect(
      await prisma.accountingExportRef.findUnique({
        where: { reportId_provider_subGroup: { reportId: report.id, provider: "xero", subGroup: "" } },
      })
    ).toBeNull();
    expect((await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } })).exportedAt).toBeNull();

    // Re-post after the crash: same key → the mock returns the SAME Invoice (no new record),
    // and the ref is now saved. No duplicate Invoice, no duplicate ref.
    const results = await adapter.post([report.id], await ctxFor(actor.id));
    expect(results[0]).toMatchObject({ ok: true, externalId: "42" });
    expect(createdInvoices.size).toBe(1); // still exactly one distinct Invoice — no duplicate create

    const ref = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "xero", subGroup: "" } },
    });
    expect(ref).not.toBeNull();
    expect(ref!.externalId).toBe("42");
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();
  });
});

describe("xeroOnlineAdapter.void", () => {
  it("voids the Invoice, removes the ref, unsets exportedAt, audits", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    const { client } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    await adapter.post([report.id], await ctxFor(actor.id));
    const ref = await prisma.accountingExportRef.findUniqueOrThrow({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "xero", subGroup: "" } },
    });

    await adapter.void(report.id, await ctxFor(actor.id));

    expect(client.voidInvoice).toHaveBeenCalledWith(ref.externalId);

    const after = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "xero", subGroup: "" } },
    });
    expect(after).toBeNull();
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).toBeNull();

    const audits = await prisma.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.xero_void" },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0].actorId).toBe(actor.id);
  });

  it("void-to-redo: a re-post after a void uses a fresh key and creates a NEW Invoice + ref", async () => {
    await ensureConnection();
    const { report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    const { client, createdInvoices } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    // First post → Invoice 42 (generation 0, no prior voids).
    const first = await adapter.post([report.id], await ctxFor(actor.id));
    expect(first[0]).toMatchObject({ ok: true, externalId: "42" });

    // Void it — the report now has one report.xero_void audit row.
    await adapter.void(report.id, await ctxFor(actor.id));

    // Re-post → generation 1 → DIFFERENT key → a brand-new Invoice (43), not the voided one.
    const second = await adapter.post([report.id], await ctxFor(actor.id));
    expect(second[0].ok).toBe(true);
    expect(second[0].externalId).toBe("43");
    expect(second[0].externalId).not.toBe(first[0].externalId);
    expect(createdInvoices.size).toBe(2); // two DISTINCT Invoices created across the two generations

    // The two createInvoice calls used different Idempotency-Keys (the point of the generation).
    const keys = vi.mocked(client.createInvoice).mock.calls.map((c) => c[1]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);

    // A fresh, single ref pointing at the new Invoice; exportedAt re-stamped.
    const ref = await prisma.accountingExportRef.findUniqueOrThrow({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "xero", subGroup: "" } },
    });
    expect(ref.externalId).toBe("43");
    expect(ref.status).toBe("posted");
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();
  });

  it("self-dealing: a user cannot void their OWN report — no voidInvoice, ref + exportedAt unchanged", async () => {
    await ensureConnection();
    const { owner, report } = await mkApprovedReport("6000");
    const actor = await mkUser("actor");
    const { client } = makeMockClient();
    const adapter = buildAdapter(async () => client);

    // Posted by someone else (post has its own self-dealing guard, so the owner can't post it).
    await adapter.post([report.id], await ctxFor(actor.id));
    const before = await prisma.accountingExportRef.findUniqueOrThrow({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "xero", subGroup: "" } },
    });

    // The OWNER tries to void their own report → rejected, nothing touched.
    await expect(adapter.void(report.id, await ctxFor(owner.id))).rejects.toThrow(/cannot void your own report/);

    expect(client.voidInvoice).not.toHaveBeenCalled();
    const after = await prisma.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: report.id, provider: "xero", subGroup: "" } },
    });
    expect(after).not.toBeNull();
    expect(after!.externalId).toBe(before.externalId);
    expect(after!.status).toBe("posted");
    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();

    // Sanity: no void audit row was written.
    const voidAudits = await prisma.auditLog.findMany({
      where: { targetType: "ExpenseReport", targetId: report.id, action: "report.xero_void" },
    });
    expect(voidAudits).toHaveLength(0);
  });
});

describe("xeroOnlineAdapter.validateConfig", () => {
  it("requires payeeMode and, in single mode, singleContactId", () => {
    const { client } = makeMockClient();
    const adapter = buildAdapter(async () => client);
    expect(() => adapter.validateConfig({})).toThrow(/payeeMode/);
    expect(() => adapter.validateConfig({ payeeMode: "single" })).toThrow(/singleContactId/);
    expect(() => adapter.validateConfig({ payeeMode: "single", singleContactId: "42" })).not.toThrow();
    expect(() => adapter.validateConfig({ payeeMode: "per-employee" })).not.toThrow();
    expect(() => adapter.validateConfig({ payeeMode: "per-employee", accountOverrides: { "6000": "6100" } })).not.toThrow();
    expect(() => adapter.validateConfig({ payeeMode: "per-employee", accountOverrides: { "6000": 5 } })).toThrow(/accountOverrides/);
  });
});
