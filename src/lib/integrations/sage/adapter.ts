// The sage-intacct-live LiveExportAdapter (Sage live connector, Task 5) — turns an APPROVED
// report into a Sage Intacct AP bill (create_bill), with the same separation-of-duties +
// already-exported guards every export path enforces, plus the idempotency + audit + void
// machinery a LIVE target needs. Guards MIRROR src/lib/integrations/xero/adapter.ts. The Sage
// boundary is injected (buildAdapter takes a getClient factory) so tests drive it with a mock
// SageClient and never touch the network.
//
// Sage idempotency differs from Xero's Idempotency-Key header: Sage has none, so we set the
// bill's externalid to deriveExternalId(reportId, generation) and query findBillByExternalId
// BEFORE create_bill — a hit means "already posted", we adopt its recordNo instead of creating a
// duplicate. Void reverses (reverse_bill), it does not delete.
import { db } from "@/lib/db";
import type { ExportContext } from "@/lib/export/adapter";
import type { LiveExportAdapter, PostResult } from "@/lib/integrations/live-adapter";
import { loadExportRows } from "@/lib/export/rows";
import { getExportConfigField, homeCurrencyOf } from "@/lib/settings";
import { assignBillNo, DEFAULT_BILL_NO_TEMPLATE } from "@/lib/sage-bill-no";
import { sageClientForActiveConnection } from "@/lib/integrations/sage/xml/gateway";
import type { SageClient } from "@/lib/integrations/sage/client";
import {
  resolveVendorId,
  buildBillInput,
  deriveExternalId,
  type SageLiveConfig,
} from "@/lib/integrations/sage/mapping";
import type { ExportConfigField } from "@/lib/export/adapter";

const PROVIDER = "sage";
const EXTERNAL_TYPE = "APBILL";
// Same default value src/lib/sage.ts uses for the exempt tax detail when unset.
const DEFAULT_EXEMPT_TAX_DETAIL = "GST Exempt Purchase";

export type GetClient = () => Promise<SageClient>;

// realmId holds the Sage companyId; read it directly (no token decrypt) for the ref rows.
async function resolveRealmId(): Promise<string> {
  const conn = await db.accountingConnection.findFirst({ where: { provider: PROVIDER }, select: { realmId: true } });
  if (!conn) throw new Error("No active Sage Intacct connection");
  return conn.realmId;
}

function validateConfig(config: unknown): void {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error("invalid sage-intacct-live config: must be an object");
  }
  const c = config as Record<string, unknown>;
  if (c.payeeMode !== "single" && c.payeeMode !== "per-employee") {
    throw new Error('invalid sage-intacct-live config: payeeMode must be "single" or "per-employee"');
  }
  if (c.payeeMode === "single" && (typeof c.singleVendorId !== "string" || c.singleVendorId.trim() === "")) {
    throw new Error("invalid sage-intacct-live config: singleVendorId is required in single payee mode");
  }
  if (c.postingMode !== undefined && c.postingMode !== "Submit" && c.postingMode !== "Draft") {
    throw new Error('invalid sage-intacct-live config: postingMode must be "Submit" or "Draft"');
  }
  if (c.singleVendorId !== undefined && typeof c.singleVendorId !== "string") {
    throw new Error("invalid sage-intacct-live config: singleVendorId must be a string");
  }
  if (c.accountOverrides !== undefined) {
    if (typeof c.accountOverrides !== "object" || c.accountOverrides === null || Array.isArray(c.accountOverrides)) {
      throw new Error("invalid sage-intacct-live config: accountOverrides must be an object of glCode → account");
    }
    for (const [gl, acct] of Object.entries(c.accountOverrides)) {
      if (typeof acct !== "string") throw new Error(`invalid sage-intacct-live config: accountOverrides["${gl}"] must be a string`);
    }
  }
}

const configSchema: ExportConfigField[] = [
  {
    key: "payeeMode",
    label: "Vendor mode",
    type: "select",
    options: [
      { value: "single", label: "One shared vendor for every report" },
      { value: "per-employee", label: "A vendor per employee (by display name)" },
    ],
    help: "Which Sage vendor each AP bill is billed against.",
  },
  { key: "singleVendorId", label: "Single vendor id", type: "text", help: "Required in single-vendor mode: the Sage VENDORID every bill posts to." },
  {
    key: "postingMode",
    label: "Posting mode",
    type: "select",
    options: [
      { value: "Submit", label: "Submit — post to the GL immediately" },
      { value: "Draft", label: "Draft — stage in Sage for review" },
    ],
    help: "Whether posted bills hit the GL right away or wait for review in Sage.",
  },
];

function taxDetail(ctx: ExportContext): { taxable: string | null; exempt: string } {
  // Shared with the CSV target: read from the sage-intacct slice, not sage-intacct-live.
  const taxable = getExportConfigField(ctx.settings, "sage-intacct", "taxDetailTaxable")?.trim() || null;
  const exempt = getExportConfigField(ctx.settings, "sage-intacct", "taxDetailExempt")?.trim() || DEFAULT_EXEMPT_TAX_DETAIL;
  return { taxable, exempt };
}

function billNoTemplate(ctx: ExportContext): string {
  return getExportConfigField(ctx.settings, "sage-intacct", "billNoTemplate")?.trim() || DEFAULT_BILL_NO_TEMPLATE;
}

async function postOne(
  getClient: GetClient,
  reportId: string,
  ctx: ExportContext,
  cfg: SageLiveConfig,
  shared: { client?: SageClient; realmId?: string },
): Promise<PostResult> {
  const report = await db.expenseReport.findUnique({
    where: { id: reportId },
    select: { id: true, name: true, ownerId: true, exportedAt: true, sageBillNo: true, decidedAt: true, createdAt: true, owner: { select: { displayName: true } } },
  });
  if (!report) return { reportId, ok: false, error: `report not found: ${reportId}` };

  if (ctx.actorId && report.ownerId === ctx.actorId) {
    return { reportId, ok: false, error: `cannot export your own report: ${report.name}` };
  }

  const existingRef = await db.accountingExportRef.findUnique({ where: { reportId_provider_subGroup: { reportId, provider: PROVIDER, subGroup: "" } } });
  if (!ctx.reexport && (existingRef !== null || report.exportedAt !== null)) {
    return { reportId, ok: false, error: `report already exported: ${report.name}` };
  }

  // The bill posts in the org's home currency (basecurr = currency = homeCurrency). Amounts are
  // already the FX-converted home amounts; the currency must exist in the Sage company or Intacct
  // rejects create_bill (surfaced as this report's failed PostResult).
  const currency = homeCurrencyOf(ctx.settings);

  const rows = await loadExportRows([reportId]);
  if (rows.length === 0) return { reportId, ok: false, error: `report has no approved receipts to export: ${report.name}` };

  if (!shared.client) shared.client = await getClient();
  if (!shared.realmId) shared.realmId = await resolveRealmId();
  const client = shared.client;
  const realmId = shared.realmId;

  // Assign (or reuse) the BILL_NO in its own transaction BEFORE the API call — it must exist to
  // build the bill, and it is stable/idempotent across retries once persisted.
  const billNo = await db.$transaction((tx) => assignBillNo(tx, { id: report.id, sageBillNo: report.sageBillNo }, billNoTemplate(ctx)));

  const vendorId = await resolveVendorId(client, { ownerName: report.owner.displayName }, cfg);

  const generation = await db.auditLog.count({ where: { targetType: "ExpenseReport", targetId: reportId, action: "report.sage_void" } });
  const externalId = deriveExternalId(reportId, generation);

  // Idempotency: a hit means this exact (report, generation) is already posted — adopt it.
  const existing = await client.findBillByExternalId(externalId);
  const recordNo = existing
    ? existing.recordNo
    : (
        await client.createBill(
          buildBillInput({
            report: { name: report.name, date: report.decidedAt ?? report.createdAt },
            rows,
            vendorId,
            billNo,
            externalId,
            action: cfg.postingMode ?? "Submit",
            cfg,
            taxDetail: taxDetail(ctx),
            currency,
          }),
        )
      ).recordNo;

  await db.$transaction(async (tx) => {
    if (!ctx.reexport) {
      const flipped = await tx.expenseReport.updateMany({ where: { id: reportId, exportedAt: null }, data: { exportedAt: new Date() } });
      if (flipped.count !== 1) throw new Error(`report already exported: lost the race to a concurrent export (${report.name})`);
    }
    await tx.accountingExportRef.upsert({
      where: { reportId_provider_subGroup: { reportId, provider: PROVIDER, subGroup: "" } },
      create: { reportId, provider: PROVIDER, realmId, externalId: recordNo, externalType: EXTERNAL_TYPE, syncToken: "", status: "posted", postedById: ctx.actorId ?? null },
      update: { realmId, externalId: recordNo, syncToken: "", status: "posted", postedById: ctx.actorId ?? null },
    });
    await tx.auditLog.create({ data: { actorId: ctx.actorId ?? null, action: ctx.reexport ? "report.sage_repost" : "report.sage_post", targetType: "ExpenseReport", targetId: reportId, detail: { externalId: recordNo } } });
  });

  return { reportId, ok: true, externalId: recordNo };
}

export function buildAdapter(getClient: GetClient): LiveExportAdapter {
  return {
    id: "sage-intacct-live",
    label: "Sage Intacct (live sync)",
    kind: "live",
    configSchema,
    validateConfig,

    async post(reportIds: string[], ctx: ExportContext): Promise<PostResult[]> {
      const cfg = ctx.config as SageLiveConfig;
      const shared: { client?: SageClient; realmId?: string } = {};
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
      if (report && ctx.actorId && report.ownerId === ctx.actorId) {
        throw new Error(`cannot void your own report: ${report.name}`);
      }
      const ref = await db.accountingExportRef.findUnique({ where: { reportId_provider_subGroup: { reportId, provider: PROVIDER, subGroup: "" } } });
      if (!ref) throw new Error(`no Sage export to void for report ${reportId}`);

      const client = await getClient();
      await client.reverseBill(ref.externalId, new Date());

      await db.$transaction(async (tx) => {
        await tx.accountingExportRef.delete({ where: { id: ref.id } });
        await tx.expenseReport.update({ where: { id: reportId }, data: { exportedAt: null } });
        await tx.auditLog.create({ data: { actorId: ctx.actorId ?? null, action: "report.sage_void", targetType: "ExpenseReport", targetId: reportId, detail: { externalId: ref.externalId } } });
      });
    },
  };
}

export const sageIntacctLiveAdapter: LiveExportAdapter = buildAdapter(() => sageClientForActiveConnection());
