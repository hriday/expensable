// The `quickbooks-online` LiveExportAdapter (QuickBooks live-connector, Task 7) — the module
// that turns an APPROVED expense report into a QuickBooks Online Bill, with the same
// separation-of-duties + already-exported guards every other export path enforces, plus the
// idempotency + audit + void machinery a LIVE (mutates an external system) target needs that a
// downloadable-file target doesn't.
//
// The Intuit boundary is injected (buildAdapter takes a `getClient` factory), so every test in
// tests/db/qbo-adapter.test.ts drives this with a mock QboClient and never touches the network
// — the exported `quickbooksOnlineAdapter` wires the real qboClientForActiveConnection().
//
// Guards MIRROR src/lib/sage.ts (buildSageExportOnce) and src/lib/export/adapters/generic-csv.ts
// exactly, deliberately NOT reimplementing them differently:
//  - Self-dealing (SoD): a report the acting user owns is rejected FIRST (owner-first
//    ordering), gated on ctx.actorId being set — a FINANCE user must not push their own
//    approved disbursement to the ledger.
//  - Already-exported: a report that already has a live AccountingExportRef (or exportedAt set)
//    is blocked unless ctx.reexport. The exportedAt stamp is a count-checked atomic updateMany
//    (re-asserting exportedAt: null), so a concurrent double-post's race loser is caught and
//    rolled back — same "lost the race" detection as Sage/generic.
//
// Fail-closed: resolveAccounts (mapping.ts) THROWS on any unmapped glCode, and that call
// happens BEFORE client.createBill — an unmapped account can never produce a Bill, it produces
// a failed PostResult instead. Never log tokens (the client owns the Intuit boundary and its
// no-token-logging discipline; nothing token-shaped reaches this module).
import { db } from "@/lib/db";
import type { ExportContext, ExportConfigField } from "@/lib/export/adapter";
import type { LiveExportAdapter, PostResult } from "@/lib/integrations/live-adapter";
import { loadExportRows } from "@/lib/export/rows";
import { qboClientForActiveConnection, type QboClient } from "@/lib/integrations/quickbooks/client";
import {
  resolveAccounts,
  resolveVendorId,
  buildBillInput,
  deriveRequestId,
  type QboLiveConfig,
} from "@/lib/integrations/quickbooks/mapping";

const PROVIDER = "quickbooks";
const EXTERNAL_TYPE = "Bill";

export type GetClient = () => Promise<QboClient>;

// The realm id is stamped on every AccountingExportRef (idempotency key context + the
// provider/realm/externalId index). Read directly (realmId only) rather than via
// getConnection() so this write path never needs to decrypt the stored tokens.
async function resolveRealmId(): Promise<string> {
  const conn = await db.accountingConnection.findFirst({
    where: { provider: PROVIDER },
    select: { realmId: true },
  });
  if (!conn) throw new Error("No active QuickBooks connection");
  return conn.realmId;
}

// A best-effort QBO app deep-link to the posted Bill. Intuit's app routes the txn by id within
// the signed-in company's session, so the realm isn't part of the path.
function billDeepLink(billId: string): string {
  return `https://app.qbo.intuit.com/app/bill?txnId=${encodeURIComponent(billId)}`;
}

// QBO returns an "object not found" style Fault when a Bill is deleted while we still hold a
// ref to it (someone deleted it directly in QuickBooks). For void() that's success, not a
// failure — the external record is already gone, so we still clear our side and audit.
function isAlreadyDeleted(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /object not found|not found|already deleted|\b5020\b|\b610\b/i.test(msg);
}

// ---- config -------------------------------------------------------------------------------

function validateConfig(config: unknown): void {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error("invalid quickbooks-online config: must be an object");
  }
  const c = config as Record<string, unknown>;

  if (c.payeeMode !== "single" && c.payeeMode !== "per-employee") {
    throw new Error('invalid quickbooks-online config: payeeMode must be "single" or "per-employee"');
  }
  if (c.payeeMode === "single" && (typeof c.singleVendorId !== "string" || c.singleVendorId.trim() === "")) {
    throw new Error("invalid quickbooks-online config: singleVendorId is required in single payee mode");
  }
  for (const key of ["singleVendorId", "defaultTaxCodeId", "apAccountId"] as const) {
    if (c[key] !== undefined && typeof c[key] !== "string") {
      throw new Error(`invalid quickbooks-online config: ${key} must be a string`);
    }
  }
  if (c.accountOverrides !== undefined) {
    if (typeof c.accountOverrides !== "object" || c.accountOverrides === null || Array.isArray(c.accountOverrides)) {
      throw new Error("invalid quickbooks-online config: accountOverrides must be an object of glCode → account id");
    }
    for (const [glCode, accountId] of Object.entries(c.accountOverrides)) {
      if (typeof accountId !== "string") {
        throw new Error(`invalid quickbooks-online config: accountOverrides["${glCode}"] must be a string account id`);
      }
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
      { value: "per-employee", label: "A vendor per employee (find-or-create)" },
    ],
    help: "Which QuickBooks Vendor each Bill is billed against.",
  },
  {
    key: "singleVendorId",
    label: "Single vendor id",
    type: "text",
    help: "Required in single-vendor mode: the QuickBooks Vendor Id every Bill is posted to.",
  },
  {
    key: "defaultTaxCodeId",
    label: "Default tax code id",
    type: "text",
    help: "Optional QuickBooks TaxCode applied to every Bill line.",
  },
  {
    key: "apAccountId",
    label: "A/P account id",
    type: "text",
    help: "Optional Accounts Payable account the Bill posts to (defaults to QuickBooks' own).",
  },
];

// ---- post ---------------------------------------------------------------------------------

async function postOne(
  getClient: GetClient,
  reportId: string,
  ctx: ExportContext,
  cfg: QboLiveConfig,
  shared: { client?: QboClient; realmId?: string },
): Promise<PostResult> {
  const report = await db.expenseReport.findUnique({
    where: { id: reportId },
    select: {
      id: true,
      name: true,
      ownerId: true,
      exportedAt: true,
      decidedAt: true,
      createdAt: true,
      owner: { select: { displayName: true, email: true } },
    },
  });
  if (!report) return { reportId, ok: false, error: `report not found: ${reportId}` };

  // Self-dealing (SoD) — checked FIRST, owner-first, exactly like buildSageExportOnce and
  // generic-csv's build(). Only when ctx.actorId is set (a system/script call has no self).
  if (ctx.actorId && report.ownerId === ctx.actorId) {
    return { reportId, ok: false, error: `cannot export your own report: ${report.name}` };
  }

  // Already-exported — a live ref OR exportedAt set blocks a fresh post unless reexport.
  const existingRef = await db.accountingExportRef.findUnique({
    where: { reportId_provider_subGroup: { reportId, provider: PROVIDER, subGroup: "" } },
  });
  if (!ctx.reexport && (existingRef !== null || report.exportedAt !== null)) {
    return { reportId, ok: false, error: `report already exported: ${report.name}` };
  }

  // Base-currency guard (v1: CAD only). The Bill is always booked in CAD (mapping.ts hardcodes
  // CurrencyRef: CAD), which is only correct when the QBO company's base currency is CAD. The
  // current QboClient exposes no CompanyInfo query, so the company base currency itself is NOT
  // yet checkable here — we assert the app-side invariant we CAN see (homeCurrency must be CAD)
  // and fail closed otherwise. Widen this to a real CompanyInfo check when the client grows one.
  const home = ctx.settings.homeCurrency;
  if (home && home.toUpperCase() !== "CAD") {
    return {
      reportId,
      ok: false,
      error: `QuickBooks live export requires a CAD base currency for v1 (home currency is ${home})`,
    };
  }

  const rows = await loadExportRows([reportId]);
  if (rows.length === 0) {
    return { reportId, ok: false, error: `report has no approved receipts to export: ${report.name}` };
  }

  if (!shared.client) shared.client = await getClient();
  if (!shared.realmId) shared.realmId = await resolveRealmId();
  const client = shared.client;
  const realmId = shared.realmId;

  // Fail-closed: resolveAccounts throws on any unmapped glCode — on the SAME rows handed to
  // buildBillInput — so an unmapped account short-circuits here, BEFORE createBill.
  const accountMap = resolveAccounts(rows, await client.queryAccounts(), cfg.accountOverrides);

  const vendorId = await resolveVendorId(
    client,
    { ownerName: report.owner.displayName, ownerEmail: report.owner.email ?? undefined },
    cfg,
  );

  const billInput = buildBillInput({
    report: { id: report.id, name: report.name, date: report.decidedAt ?? report.createdAt },
    receipts: rows,
    vendorId,
    accountMap,
    cfg,
  });

  // Deterministic requestid — Intuit dedupes a retried create-bill by requestid within a
  // rolling window, so a crash between here and the ref write below is safe to retry: the
  // re-post's createBill returns the SAME Bill instead of a duplicate.
  //
  // The requestid is keyed by reportId AND a "post generation" = the count of prior voids for
  // this report. A network retry of the SAME post attempt (no void in between) sees the same
  // void-count → same requestid → Intuit dedup → no duplicate Bill (idempotency preserved). But
  // a re-post AFTER a void() sees an incremented void-count → a NEW requestid → a FRESH Bill,
  // instead of hitting Intuit's dedup window and getting the original (now-deleted) Bill back.
  const generation = await db.auditLog.count({
    where: { targetType: "ExpenseReport", targetId: reportId, action: "report.quickbooks_void" },
  });
  const bill = await client.createBill(billInput, deriveRequestId(reportId, generation));

  await db.$transaction(async (tx) => {
    // Count-checked atomic stamp (skipped on reexport, like Sage): re-assert exportedAt: null
    // so a concurrent post that already committed its own stamp matches zero rows here and this
    // whole transaction rolls back — the race loser gets the same "already exported" outcome a
    // sequential second call would.
    if (!ctx.reexport) {
      const flipped = await tx.expenseReport.updateMany({
        where: { id: reportId, exportedAt: null },
        data: { exportedAt: new Date() },
      });
      if (flipped.count !== 1) {
        throw new Error(`report already exported: lost the race to a concurrent export (${report.name})`);
      }
    }

    // Upsert on the (reportId, provider) unique: a fresh post creates the ref; a reexport (ref
    // already present) updates it in place — either way exactly one ref per report+provider, so
    // there is never a duplicate ref even across the idempotent retry path.
    await tx.accountingExportRef.upsert({
      where: { reportId_provider_subGroup: { reportId, provider: PROVIDER, subGroup: "" } },
      create: {
        reportId,
        provider: PROVIDER,
        realmId,
        externalId: bill.id,
        externalType: EXTERNAL_TYPE,
        syncToken: bill.syncToken,
        status: "posted",
        postedById: ctx.actorId ?? null,
      },
      update: {
        realmId,
        externalId: bill.id,
        syncToken: bill.syncToken,
        status: "posted",
        postedById: ctx.actorId ?? null,
      },
    });

    await tx.auditLog.create({
      data: {
        actorId: ctx.actorId ?? null,
        action: ctx.reexport ? "report.quickbooks_repost" : "report.quickbooks_post",
        targetType: "ExpenseReport",
        targetId: reportId,
        detail: { externalId: bill.id },
      },
    });
  });

  return { reportId, ok: true, externalId: bill.id, externalUrl: billDeepLink(bill.id) };
}

// ---- adapter factory ----------------------------------------------------------------------

export function buildAdapter(getClient: GetClient): LiveExportAdapter {
  return {
    id: "quickbooks-online",
    label: "QuickBooks Online (live sync)",
    kind: "live",
    configSchema,
    validateConfig,

    async post(reportIds: string[], ctx: ExportContext): Promise<PostResult[]> {
      const cfg = ctx.config as QboLiveConfig;
      // Client + realmId are resolved lazily and shared across the batch (one connection for
      // the whole call), but each report is otherwise isolated — one report's failure (mapping,
      // validation, a transient createBill error) becomes its own ok:false PostResult and never
      // aborts the others.
      const shared: { client?: QboClient; realmId?: string } = {};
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
      // Self-dealing (SoD) — same owner-first check post() enforces, before ANY work: a FINANCE
      // user must not void (reverse the ledger entry for) their own report. Checked first, only
      // when ctx.actorId is set, and NOTHING is touched (no deleteBill, no ref delete, no
      // exportedAt unset) when it trips.
      const report = await db.expenseReport.findUnique({
        where: { id: reportId },
        select: { ownerId: true, name: true },
      });
      if (report && ctx.actorId && report.ownerId === ctx.actorId) {
        throw new Error(`cannot void your own report: ${report.name}`);
      }

      const ref = await db.accountingExportRef.findUnique({
        where: { reportId_provider_subGroup: { reportId, provider: PROVIDER, subGroup: "" } },
      });
      if (!ref) throw new Error(`no QuickBooks export to void for report ${reportId}`);

      const client = await getClient();
      try {
        await client.deleteBill(ref.externalId, ref.syncToken);
      } catch (err) {
        // Already gone in QBO → treat as voided (clear our side anyway). A stale SyncToken can't
        // be recovered with the current client (no get-bill), so anything that isn't an
        // already-deleted Fault is surfaced.
        if (!isAlreadyDeleted(err)) throw err;
      }

      await db.$transaction(async (tx) => {
        await tx.accountingExportRef.delete({ where: { id: ref.id } });
        await tx.expenseReport.update({ where: { id: reportId }, data: { exportedAt: null } });
        await tx.auditLog.create({
          data: {
            actorId: ctx.actorId ?? null,
            action: "report.quickbooks_void",
            targetType: "ExpenseReport",
            targetId: reportId,
            detail: { externalId: ref.externalId },
          },
        });
      });
    },
  };
}

// Production wiring: the real Intuit client bound to the single stored QuickBooks connection.
export const quickbooksOnlineAdapter: LiveExportAdapter = buildAdapter(() => qboClientForActiveConnection());
