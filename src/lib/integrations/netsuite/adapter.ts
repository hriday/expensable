// The netsuite-online LiveExportAdapter — posts an APPROVED report to NetSuite as one or more
// Vendor Bills (one per subsidiary; a report's receipts can span entities→subsidiaries). Guards
// MIRROR the other live adapters (SoD owner-first, already-exported, CAD, fail-closed mapping).
// Idempotency is native: each bill is written via upsert-by-externalId; externalId is
// generation-keyed (count of prior report.netsuite_void). Void deletes every bill for the report.
import { db } from "@/lib/db";
import type { ExportContext, ExportConfigField } from "@/lib/export/adapter";
import type { LiveExportAdapter, PostResult } from "@/lib/integrations/live-adapter";
import { loadExportRows } from "@/lib/export/rows";
import { homeCurrencyOf } from "@/lib/settings";
import { netsuiteClientForActiveConnection, type NetSuiteClient } from "@/lib/integrations/netsuite/client";
import {
  groupBySubsidiary,
  resolveAccounts,
  resolveVendorId,
  buildVendorBillInput,
  deriveExternalId,
  type NetSuiteLiveConfig,
} from "@/lib/integrations/netsuite/mapping";

const PROVIDER = "netsuite";
const EXTERNAL_TYPE = "VENDORBILL";

export type GetClient = () => Promise<NetSuiteClient>;

async function resolveRealmId(): Promise<string> {
  const conn = await db.accountingConnection.findFirst({ where: { provider: PROVIDER }, select: { realmId: true } });
  if (!conn) throw new Error("No active NetSuite connection");
  return conn.realmId;
}

function validateConfig(config: unknown): void {
  if (typeof config !== "object" || config === null || Array.isArray(config)) throw new Error("invalid netsuite-online config: must be an object");
  const c = config as Record<string, unknown>;
  if (c.payeeMode !== "single" && c.payeeMode !== "per-employee") throw new Error('invalid netsuite-online config: payeeMode must be "single" or "per-employee"');
  if (c.payeeMode === "single" && (typeof c.singleVendorId !== "string" || c.singleVendorId.trim() === "")) throw new Error("invalid netsuite-online config: singleVendorId is required in single payee mode");
  if (typeof c.subsidiaryMap !== "object" || c.subsidiaryMap === null || Array.isArray(c.subsidiaryMap)) throw new Error("invalid netsuite-online config: subsidiaryMap is required (entity code → subsidiary id)");
  if (Object.keys(c.subsidiaryMap as object).length === 0) throw new Error("invalid netsuite-online config: subsidiaryMap must map at least one entity");
  if (c.approvalStatus !== undefined && c.approvalStatus !== "approved" && c.approvalStatus !== "pendingApproval") throw new Error('invalid netsuite-online config: approvalStatus must be "approved" or "pendingApproval"');
}

const configSchema: ExportConfigField[] = [
  { key: "payeeMode", label: "Vendor mode", type: "select", options: [ { value: "single", label: "One shared vendor for every report" }, { value: "per-employee", label: "A vendor per employee (by name)" } ], help: "Which NetSuite vendor each bill is billed against." },
  { key: "singleVendorId", label: "Single vendor id", type: "text", help: "Required in single-vendor mode: the NetSuite vendor internal id." },
  { key: "approvalStatus", label: "Approval status", type: "select", options: [ { value: "approved", label: "Approved — post to the ledger" }, { value: "pendingApproval", label: "Pending approval — review in NetSuite" } ], help: "Whether posted bills are approved immediately or wait for review in NetSuite." },
];

type PostAttempt = { subsidiaryId: string; externalId: string; recordNo?: string; error?: string };

async function postOne(
  getClient: GetClient,
  reportId: string,
  ctx: ExportContext,
  cfg: NetSuiteLiveConfig,
  shared: { client?: NetSuiteClient; realmId?: string },
): Promise<PostResult> {
  const report = await db.expenseReport.findUnique({
    where: { id: reportId },
    select: { id: true, name: true, ownerId: true, exportedAt: true, decidedAt: true, createdAt: true, owner: { select: { displayName: true, email: true } } },
  });
  if (!report) return { reportId, ok: false, error: `report not found: ${reportId}` };
  if (ctx.actorId && report.ownerId === ctx.actorId) return { reportId, ok: false, error: `cannot export your own report: ${report.name}` };

  // "Already exported" keys on exportedAt ONLY (not the presence of refs): exportedAt is stamped
  // only when EVERY subsidiary bill succeeded, so a partially-posted report (some refs, exportedAt
  // still null) must be allowed to retry — the per-subsidiary upsert is idempotent, so re-posting
  // an already-posted subsidiary is a safe no-op and only the missing ones get created.
  if (!ctx.reexport && report.exportedAt !== null) return { reportId, ok: false, error: `report already exported: ${report.name}` };

  // Bills are booked in the org's home currency (same value for every subsidiary group). Amounts
  // are already the FX-converted home amounts; the currency must be enabled for the vendor/account
  // in NetSuite or the create is rejected (surfaced per group as a failed PostResult).
  const currency = homeCurrencyOf(ctx.settings);

  const rows = await loadExportRows([reportId]);
  if (rows.length === 0) return { reportId, ok: false, error: `report has no approved receipts to export: ${report.name}` };

  if (!shared.client) shared.client = await getClient();
  if (!shared.realmId) shared.realmId = await resolveRealmId();
  const client = shared.client;
  const realmId = shared.realmId;

  // Fail-closed BEFORE any API write: account mapping + subsidiary grouping both throw on a bad map.
  resolveAccounts(rows, await client.queryAccounts(), cfg.accountOverrides);
  const groups = groupBySubsidiary(rows, cfg); // throws on an unmapped entity
  const vendorId = await resolveVendorId(client, { ownerName: report.owner.displayName, ownerEmail: report.owner.email ?? undefined }, cfg);

  const generation = await db.auditLog.count({ where: { targetType: "ExpenseReport", targetId: reportId, action: "report.netsuite_void" } });

  // Upsert one bill per subsidiary (outside any txn). Collect per-subsidiary outcomes so a partial
  // failure records the successes and lets a retry finish the rest.
  const attempts: PostAttempt[] = [];
  for (const [subsidiaryId, subRows] of groups) {
    const externalId = deriveExternalId(reportId, subsidiaryId, generation);
    try {
      const bill = buildVendorBillInput({ report: { name: report.name, date: report.decidedAt ?? report.createdAt }, rows: subRows, vendorId, subsidiaryId, cfg, currency });
      const ref = await client.upsertVendorBill(externalId, bill);
      attempts.push({ subsidiaryId, externalId, recordNo: ref.id });
    } catch (err) {
      attempts.push({ subsidiaryId, externalId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const succeeded = attempts.filter((a) => a.recordNo);
  const failed = attempts.filter((a) => a.error);

  await db.$transaction(async (tx) => {
    for (const a of succeeded) {
      await tx.accountingExportRef.upsert({
        where: { reportId_provider_subGroup: { reportId, provider: PROVIDER, subGroup: a.subsidiaryId } },
        create: { reportId, provider: PROVIDER, realmId, externalId: a.recordNo!, externalType: EXTERNAL_TYPE, syncToken: "", status: "posted", subGroup: a.subsidiaryId, postedById: ctx.actorId ?? null },
        update: { realmId, externalId: a.recordNo!, status: "posted", postedById: ctx.actorId ?? null },
      });
    }
    // Stamp exportedAt + audit only when the WHOLE report posted (every subsidiary).
    if (failed.length === 0 && !ctx.reexport) {
      const flipped = await tx.expenseReport.updateMany({ where: { id: reportId, exportedAt: null }, data: { exportedAt: new Date() } });
      if (flipped.count !== 1) throw new Error(`report already exported: lost the race to a concurrent export (${report.name})`);
    }
    if (failed.length === 0) {
      await tx.auditLog.create({ data: { actorId: ctx.actorId ?? null, action: ctx.reexport ? "report.netsuite_repost" : "report.netsuite_post", targetType: "ExpenseReport", targetId: reportId, detail: { bills: succeeded.map((a) => a.recordNo!) } } });
    }
  });

  if (failed.length > 0) {
    return { reportId, ok: false, error: `posted ${succeeded.length}/${attempts.length} subsidiaries; failed: ${failed.map((f) => `${f.subsidiaryId} (${f.error})`).join("; ")}` };
  }
  return { reportId, ok: true, externalId: succeeded[0]?.recordNo };
}

export function buildAdapter(getClient: GetClient): LiveExportAdapter {
  return {
    id: "netsuite-online",
    label: "NetSuite (live sync)",
    kind: "live",
    configSchema,
    validateConfig,

    async post(reportIds: string[], ctx: ExportContext): Promise<PostResult[]> {
      const cfg = ctx.config as NetSuiteLiveConfig;
      const shared: { client?: NetSuiteClient; realmId?: string } = {};
      const results: PostResult[] = [];
      for (const reportId of reportIds) {
        try {
          results.push(await postOne(getClient, reportId, ctx, cfg, shared));
        } catch (err) {
          results.push({ reportId, ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return results;
    },

    async void(reportId: string, ctx: ExportContext): Promise<void> {
      const report = await db.expenseReport.findUnique({ where: { id: reportId }, select: { ownerId: true, name: true } });
      if (report && ctx.actorId && report.ownerId === ctx.actorId) throw new Error(`cannot void your own report: ${report.name}`);
      const refs = await db.accountingExportRef.findMany({ where: { reportId, provider: PROVIDER } });
      if (refs.length === 0) throw new Error(`no NetSuite export to void for report ${reportId}`);

      const client = await getClient();
      // NetSuite errors if a bill has payments applied → surfaced, and nothing local is cleared.
      for (const ref of refs) await client.deleteVendorBill(ref.externalId);

      await db.$transaction(async (tx) => {
        await tx.accountingExportRef.deleteMany({ where: { reportId, provider: PROVIDER } });
        await tx.expenseReport.update({ where: { id: reportId }, data: { exportedAt: null } });
        await tx.auditLog.create({ data: { actorId: ctx.actorId ?? null, action: "report.netsuite_void", targetType: "ExpenseReport", targetId: reportId, detail: { bills: refs.map((r) => r.externalId) } } });
      });
    },
  };
}

export const netsuiteOnlineAdapter: LiveExportAdapter = buildAdapter(() => netsuiteClientForActiveConnection());
