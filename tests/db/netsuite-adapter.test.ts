import { describe, it, expect, beforeEach, afterAll, vi } from "vitest";
import { PrismaClient, ReceiptSource, ReportStatus, Role } from "@prisma/client";
import { buildAdapter } from "@/lib/integrations/netsuite/adapter";
import { getSettings } from "@/lib/settings";
import type { ExportContext } from "@/lib/export/adapter";
import type { NetSuiteClient } from "@/lib/integrations/netsuite/client";
import { deriveExternalId, type NetSuiteLiveConfig } from "@/lib/integrations/netsuite/mapping";

const prisma = new PrismaClient();

beforeEach(async () => {
  await prisma.appSetting.deleteMany({ where: { key: { in: ["exportConfig", "activeExportTarget"] } } });
  await prisma.accountingConnection.deleteMany({ where: { provider: "netsuite" } });
});

afterAll(async () => {
  await prisma.appSetting.deleteMany({ where: { key: { in: ["exportConfig", "activeExportTarget"] } } });
  await prisma.accountingConnection.deleteMany({ where: { provider: "netsuite" } });
  await prisma.$disconnect();
});

// upsertVendorBill returns a stable record id per externalId (models NetSuite's upsert-by-eid:
// re-upserting the same eid returns the same record). queryAccounts returns the glCodes as
// account internal ids so resolveAccounts passes.
function fakeClient(over: Partial<NetSuiteClient> = {}): NetSuiteClient {
  const created = new Map<string, string>();
  let next = 9000;
  return {
    queryAccounts: vi.fn(async () => [{ code: "500" }, { code: "600" }]),
    findVendorId: vi.fn(async (n: string) => n),
    upsertVendorBill: vi.fn(async (externalId: string) => {
      const existing = created.get(externalId);
      if (existing) return { id: existing };
      next += 1;
      const id = String(next);
      created.set(externalId, id);
      return { id };
    }),
    deleteVendorBill: vi.fn(async () => {}),
    refreshIfNeeded: vi.fn(async () => {}),
    ...over,
  };
}

async function mkUser(tag: string) {
  return prisma.user.create({
    data: { email: `ns-adapter-${tag}-${Date.now()}-${Math.random()}@ns.test`, displayName: tag, role: Role.EMPLOYEE },
  });
}

async function ensureConnection(realmId = "1234567_SB1") {
  await prisma.accountingConnection.deleteMany({ where: { provider: "netsuite" } });
  await prisma.accountingConnection.create({
    data: { provider: "netsuite", realmId, accessToken: "t", refreshToken: "r", accessExpiresAt: new Date(Date.now() + 3600e3), status: "connected" },
  });
}

// Two receipts in two DIFFERENT entities → two subsidiaries. Returns the entity codes so the
// config's subsidiaryMap can address them.
async function mkMultiEntityReport(ownerTag = "owner") {
  const owner = await mkUser(ownerTag);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const catA = await prisma.category.create({ data: { name: `ns-cat-a-${suffix}`, description: "d", glCode: "500" } });
  const catB = await prisma.category.create({ data: { name: `ns-cat-b-${suffix}`, description: "d", glCode: "600" } });
  const codeCA = `CA-${suffix}`;
  const codeUS = `US-${suffix}`;
  const entA = await prisma.entity.create({ data: { name: `ns-ent-a-${suffix}`, code: codeCA, active: true } });
  const entB = await prisma.entity.create({ data: { name: `ns-ent-b-${suffix}`, code: codeUS, active: true } });
  const report = await prisma.expenseReport.create({
    data: { name: `NS Report ${Math.random()}`, ownerId: owner.id, status: ReportStatus.APPROVED, decidedAt: new Date("2031-08-01T00:00:00.000Z") },
  });
  for (const [entity, category] of [[entA, catA], [entB, catB]] as const) {
    await prisma.receipt.create({
      data: {
        imagePath: "/nonexistent.jpg", source: ReceiptSource.WEB, ownerId: owner.id, entityId: entity.id, reportId: report.id,
        categoryId: category.id, merchant: "Acme Co", reason: "Client dinner", currency: "CAD", total: "100.00", homeAmount: "100.00",
        purchaseDate: new Date("2031-08-01T00:00:00.000Z"),
      },
    });
  }
  return { owner, report, subsidiaryMap: { [codeCA]: "1", [codeUS]: "2" } };
}

async function baseCtx(actorId: string, cfg: NetSuiteLiveConfig, opts: { reexport?: boolean; homeCurrency?: string } = {}): Promise<ExportContext> {
  return {
    settings: { ...(await getSettings()), homeCurrency: opts.homeCurrency ?? "CAD" },
    config: cfg,
    actorId,
    reexport: opts.reexport ?? false,
    targetId: "netsuite-online",
  };
}

describe("netsuiteOnlineAdapter.post (multi-bill)", () => {
  it("happy path: one bill per subsidiary, two refs with distinct subGroup, exportedAt + audit", async () => {
    await ensureConnection();
    const { report, subsidiaryMap } = await mkMultiEntityReport();
    const actor = await mkUser("actor");
    const cfg: NetSuiteLiveConfig = { payeeMode: "single", singleVendorId: "V1", subsidiaryMap };
    const client = fakeClient();
    const results = await buildAdapter(async () => client).post([report.id], await baseCtx(actor.id, cfg));

    expect(results[0]).toMatchObject({ reportId: report.id, ok: true });
    expect(client.upsertVendorBill).toHaveBeenCalledTimes(2);
    const eids = vi.mocked(client.upsertVendorBill).mock.calls.map((c) => c[0]).sort();
    expect(eids).toEqual([deriveExternalId(report.id, "1", 0), deriveExternalId(report.id, "2", 0)].sort());

    const refs = await prisma.accountingExportRef.findMany({ where: { reportId: report.id, provider: "netsuite" } });
    expect(refs.map((r) => r.subGroup).sort()).toEqual(["1", "2"]);
    expect(refs.every((r) => r.externalType === "VENDORBILL" && r.status === "posted")).toBe(true);

    const refreshed = await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } });
    expect(refreshed.exportedAt).not.toBeNull();
    const audits = await prisma.auditLog.findMany({ where: { targetType: "ExpenseReport", targetId: report.id, action: "report.netsuite_post" } });
    expect(audits).toHaveLength(1);
  });

  it("partial success: one subsidiary fails → ok:false, the other ref written, exportedAt null; retry completes", async () => {
    await ensureConnection();
    const { report, subsidiaryMap } = await mkMultiEntityReport();
    const actor = await mkUser("actor");
    const cfg: NetSuiteLiveConfig = { payeeMode: "single", singleVendorId: "V1", subsidiaryMap };
    const failing = fakeClient({
      upsertVendorBill: vi.fn(async (externalId: string, bill: Record<string, unknown>) => {
        if ((bill.subsidiary as { id: string }).id === "2") throw new Error("boom-2");
        return { id: "8001" };
      }),
    });
    const first = await buildAdapter(async () => failing).post([report.id], await baseCtx(actor.id, cfg));
    expect(first[0].ok).toBe(false);
    expect(first[0].error).toMatch(/2 \(boom-2\)/);

    const refsAfterPartial = await prisma.accountingExportRef.findMany({ where: { reportId: report.id, provider: "netsuite" } });
    expect(refsAfterPartial.map((r) => r.subGroup)).toEqual(["1"]);
    expect((await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } })).exportedAt).toBeNull();

    // Retry (plain post, NOT reexport) — allowed because exportedAt is still null; completes.
    const retry = await buildAdapter(async () => fakeClient()).post([report.id], await baseCtx(actor.id, cfg));
    expect(retry[0].ok).toBe(true);
    const refsAfterRetry = await prisma.accountingExportRef.findMany({ where: { reportId: report.id, provider: "netsuite" } });
    expect(refsAfterRetry.map((r) => r.subGroup).sort()).toEqual(["1", "2"]);
    expect((await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } })).exportedAt).not.toBeNull();
  });

  it("already-exported: exportedAt set blocks a plain re-post", async () => {
    await ensureConnection();
    const { report, subsidiaryMap } = await mkMultiEntityReport();
    const actor = await mkUser("actor");
    const cfg: NetSuiteLiveConfig = { payeeMode: "single", singleVendorId: "V1", subsidiaryMap };
    await buildAdapter(async () => fakeClient()).post([report.id], await baseCtx(actor.id, cfg));
    const client = fakeClient();
    const again = await buildAdapter(async () => client).post([report.id], await baseCtx(actor.id, cfg));
    expect(again[0].ok).toBe(false);
    expect(again[0].error).toMatch(/already exported/);
    expect(client.upsertVendorBill).not.toHaveBeenCalled();
  });

  it("idempotent reexport: re-posting upserts the same eids, no duplicate refs", async () => {
    await ensureConnection();
    const { report, subsidiaryMap } = await mkMultiEntityReport();
    const actor = await mkUser("actor");
    const cfg: NetSuiteLiveConfig = { payeeMode: "single", singleVendorId: "V1", subsidiaryMap };
    const client = fakeClient();
    const adapter = buildAdapter(async () => client);
    await adapter.post([report.id], await baseCtx(actor.id, cfg));
    await adapter.post([report.id], await baseCtx(actor.id, cfg, { reexport: true }));
    const refs = await prisma.accountingExportRef.findMany({ where: { reportId: report.id, provider: "netsuite" } });
    expect(refs.map((r) => r.subGroup).sort()).toEqual(["1", "2"]);
  });

  it("self-dealing: rejects a report owned by the actor, no upsert", async () => {
    await ensureConnection();
    const { owner, report, subsidiaryMap } = await mkMultiEntityReport();
    const cfg: NetSuiteLiveConfig = { payeeMode: "single", singleVendorId: "V1", subsidiaryMap };
    const client = fakeClient();
    const results = await buildAdapter(async () => client).post([report.id], await baseCtx(owner.id, cfg));
    expect(results[0].ok).toBe(false);
    expect(results[0].error).toMatch(/cannot export your own report/);
    expect(client.upsertVendorBill).not.toHaveBeenCalled();
  });

  it("posts in the org's home currency — a non-CAD home currency no longer rejects", async () => {
    await ensureConnection();
    const { report, subsidiaryMap } = await mkMultiEntityReport();
    const actor = await mkUser("actor");
    const cfg: NetSuiteLiveConfig = { payeeMode: "single", singleVendorId: "V1", subsidiaryMap };
    const client = fakeClient();
    const results = await buildAdapter(async () => client).post([report.id], await baseCtx(actor.id, cfg, { homeCurrency: "EUR" }));
    expect(results[0].ok).toBe(true);
    // Every subsidiary bill is booked in the home currency.
    for (const call of vi.mocked(client.upsertVendorBill).mock.calls) {
      expect((call[1] as { currency: { refName: string } }).currency.refName).toBe("EUR");
    }
    expect(client.upsertVendorBill).toHaveBeenCalled();
  });
});

describe("netsuiteOnlineAdapter.void", () => {
  it("deletes all bills, clears all refs + exportedAt, audits; re-post uses fresh eids", async () => {
    await ensureConnection();
    const { report, subsidiaryMap } = await mkMultiEntityReport();
    const actor = await mkUser("actor");
    const cfg: NetSuiteLiveConfig = { payeeMode: "single", singleVendorId: "V1", subsidiaryMap };
    const client = fakeClient();
    const adapter = buildAdapter(async () => client);

    await adapter.post([report.id], await baseCtx(actor.id, cfg));
    const firstEids = vi.mocked(client.upsertVendorBill).mock.calls.map((c) => c[0]).sort();

    await adapter.void(report.id, await baseCtx(actor.id, cfg));
    expect(client.deleteVendorBill).toHaveBeenCalledTimes(2);
    expect(await prisma.accountingExportRef.findMany({ where: { reportId: report.id, provider: "netsuite" } })).toHaveLength(0);
    expect((await prisma.expenseReport.findUniqueOrThrow({ where: { id: report.id } })).exportedAt).toBeNull();
    expect(await prisma.auditLog.findMany({ where: { targetType: "ExpenseReport", targetId: report.id, action: "report.netsuite_void" } })).toHaveLength(1);

    // Re-post: generation incremented → fresh eids.
    await adapter.post([report.id], await baseCtx(actor.id, cfg));
    const secondEids = vi.mocked(client.upsertVendorBill).mock.calls.slice(2).map((c) => c[0]).sort();
    expect(secondEids).not.toEqual(firstEids);
    const refs = await prisma.accountingExportRef.findMany({ where: { reportId: report.id, provider: "netsuite" } });
    expect(refs.map((r) => r.subGroup).sort()).toEqual(["1", "2"]);
  });

  it("self-dealing: a user cannot void their own report — no deleteVendorBill, refs untouched", async () => {
    await ensureConnection();
    const { owner, report, subsidiaryMap } = await mkMultiEntityReport();
    const actor = await mkUser("actor");
    const cfg: NetSuiteLiveConfig = { payeeMode: "single", singleVendorId: "V1", subsidiaryMap };
    const client = fakeClient();
    const adapter = buildAdapter(async () => client);
    await adapter.post([report.id], await baseCtx(actor.id, cfg));

    await expect(adapter.void(report.id, await baseCtx(owner.id, cfg))).rejects.toThrow(/cannot void your own report/);
    expect(client.deleteVendorBill).not.toHaveBeenCalled();
    expect(await prisma.accountingExportRef.findMany({ where: { reportId: report.id, provider: "netsuite" } })).toHaveLength(2);
  });
});
