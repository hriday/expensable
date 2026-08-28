// The `xero-online` LiveExportAdapter (Xero live-connector, Task 5) — the module that turns an
// APPROVED expense report into a Xero ACCPAY Invoice (a bill), with the same
// separation-of-duties + already-exported guards every other export path enforces, plus the
// idempotency + audit + void machinery a LIVE (mutates an external system) target needs that a
// downloadable-file target doesn't.
//
// The Xero boundary is injected (buildAdapter takes a `getClient` factory), so every test in
// tests/db/xero-adapter.test.ts drives this with a mock XeroClient and never touches the network
// — the exported `xeroOnlineAdapter` wires the real xeroClientForActiveConnection().
//
// Guards MIRROR src/lib/integrations/quickbooks/adapter.ts exactly, deliberately NOT
// reimplementing them differently:
//  - Self-dealing (SoD): a report the acting user owns is rejected FIRST (owner-first
//    ordering), gated on ctx.actorId being set — a FINANCE user must not push their own
//    approved disbursement to the ledger.
//  - Already-exported: a report that already has a live AccountingExportRef (or exportedAt set)
//    is blocked unless ctx.reexport. The exportedAt stamp is a count-checked atomic updateMany
//    (re-asserting exportedAt: null), so a concurrent double-post's race loser is caught and
//    rolled back.
//
// Fail-closed: resolveAccounts (mapping.ts) THROWS on any unmapped glCode, and that call
// happens on the SAME rows handed to buildInvoiceInput, BEFORE client.createInvoice — an
// unmapped account can never produce an Invoice, it produces a failed PostResult instead. Never
// log tokens (the client owns the Xero boundary and its no-token-logging discipline; nothing
// token-shaped reaches this module).
import { db } from "@/lib/db";
import type { ExportContext, ExportConfigField } from "@/lib/export/adapter";
import type { LiveExportAdapter, PostResult } from "@/lib/integrations/live-adapter";
import { loadExportRows } from "@/lib/export/rows";
import { xeroClientForActiveConnection, type XeroClient } from "@/lib/integrations/xero/client";
import {
  resolveAccounts,
  resolveContactId,
  buildInvoiceInput,
  deriveIdempotencyKey,
  type XeroLiveConfig,
} from "@/lib/integrations/xero/mapping";

const PROVIDER = "xero";
const EXTERNAL_TYPE = "ACCPAY";

export type GetClient = () => Promise<XeroClient>;

// The realm id (Xero tenant id) is stamped on every AccountingExportRef (idempotency key
// context + the provider/realm/externalId index). Read directly (realmId only) rather than via
// getConnection() so this write path never needs to decrypt the stored tokens.
async function resolveRealmId(): Promise<string> {
  const conn = await db.accountingConnection.findFirst({
    where: { provider: PROVIDER },
    select: { realmId: true },
  });
  if (!conn) throw new Error("No active Xero connection");
  return conn.realmId;
}

// A best-effort Xero deep-link to the posted bill (ACCPAY invoice). Xero routes the invoice by
// its InvoiceID within the signed-in organisation's session.
function invoiceDeepLink(invoiceId: string): string {
  return `https://go.xero.com/AccountsPayable/View.aspx?InvoiceID=${encodeURIComponent(invoiceId)}`;
}

// ---- config -------------------------------------------------------------------------------

function validateConfig(config: unknown): void {
  if (typeof config !== "object" || config === null || Array.isArray(config)) {
    throw new Error("invalid xero-online config: must be an object");
  }
  const c = config as Record<string, unknown>;

  if (c.payeeMode !== "single" && c.payeeMode !== "per-employee") {
    throw new Error('invalid xero-online config: payeeMode must be "single" or "per-employee"');
  }
  if (c.payeeMode === "single" && (typeof c.singleContactId !== "string" || c.singleContactId.trim() === "")) {
    throw new Error("invalid xero-online config: singleContactId is required in single payee mode");
  }
  for (const key of ["singleContactId", "defaultTaxType"] as const) {
    if (c[key] !== undefined && typeof c[key] !== "string") {
      throw new Error(`invalid xero-online config: ${key} must be a string`);
    }
  }
  if (c.accountOverrides !== undefined) {
    if (typeof c.accountOverrides !== "object" || c.accountOverrides === null || Array.isArray(c.accountOverrides)) {
      throw new Error("invalid xero-online config: accountOverrides must be an object of glCode → account code");
    }
    for (const [glCode, accountCode] of Object.entries(c.accountOverrides)) {
      if (typeof accountCode !== "string") {
        throw new Error(`invalid xero-online config: accountOverrides["${glCode}"] must be a string account code`);
      }
    }
  }
}

const configSchema: ExportConfigField[] = [
  {
    key: "payeeMode",
    label: "Contact mode",
    type: "select",
    options: [
      { value: "single", label: "One shared contact for every report" },
      { value: "per-employee", label: "A contact per employee (find-or-create)" },
    ],
    help: "Which Xero Contact each ACCPAY invoice is billed against.",
  },
  {
    key: "singleContactId",
    label: "Single contact id",
    type: "text",
    help: "Required in single-contact mode: the Xero ContactID every invoice is posted to.",
  },
  {
    key: "defaultTaxType",
    label: "Default tax type",
    type: "text",
    help: "Optional Xero TaxType applied to every invoice line (defaults to NONE).",
  },
];

// ---- post ---------------------------------------------------------------------------------

async function postOne(
  getClient: GetClient,
  reportId: string,
  ctx: ExportContext,
  cfg: XeroLiveConfig,
  shared: { client?: XeroClient; realmId?: string },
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

  // Self-dealing (SoD) — checked FIRST, owner-first, exactly like the QBO adapter. Only when
  // ctx.actorId is set (a system/script call has no self).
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

  // Base-currency guard (v1: CAD only). The invoice is always booked in CAD (mapping.ts
  // hardcodes CurrencyCode: CAD), which is only correct when the Xero organisation's base
  // currency is CAD. The current XeroClient exposes no org-info query, so the org base currency
  // itself is NOT yet checkable here — we assert the app-side invariant we CAN see (homeCurrency
  // must be CAD) and fail closed otherwise.
  const home = ctx.settings.homeCurrency;
  if (home && home.toUpperCase() !== "CAD") {
    return {
      reportId,
      ok: false,
      error: `Xero live export requires a CAD base currency for v1 (home currency is ${home})`,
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
  // buildInvoiceInput — so an unmapped account short-circuits here, BEFORE createInvoice.
  resolveAccounts(rows, await client.queryAccounts(), cfg.accountOverrides);

  const contactId = await resolveContactId(
    client,
    { ownerName: report.owner.displayName, ownerEmail: report.owner.email ?? undefined },
    cfg,
  );

  const invoiceInput = buildInvoiceInput({
    report: { name: report.name, date: report.decidedAt ?? report.createdAt },
    receipts: rows,
    contactId,
    cfg,
  });

  // Deterministic Idempotency-Key — Xero dedupes a retried create-invoice by this key within a
  // rolling window, so a crash between here and the ref write below is safe to retry: the
  // re-post's createInvoice returns the SAME Invoice instead of a duplicate.
  //
  // The key is derived from reportId AND a "post generation" = the count of prior voids for this
  // report. A network retry of the SAME post attempt (no void in between) sees the same
  // void-count → same key → Xero dedup → no duplicate Invoice. But a re-post AFTER a void() sees
  // an incremented void-count → a NEW key → a FRESH Invoice, instead of hitting Xero's dedup
  // window and getting the original (now-voided) Invoice back.
  const generation = await db.auditLog.count({
    where: { targetType: "ExpenseReport", targetId: reportId, action: "report.xero_void" },
  });
  const invoice = await client.createInvoice(invoiceInput, deriveIdempotencyKey(reportId, generation));

  await db.$transaction(async (tx) => {
    // Count-checked atomic stamp (skipped on reexport): re-assert exportedAt: null so a
    // concurrent post that already committed its own stamp matches zero rows here and this whole
    // transaction rolls back — the race loser gets the same "already exported" outcome a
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
        externalId: invoice.invoiceId,
        externalType: EXTERNAL_TYPE,
        syncToken: "",
        status: "posted",
        postedById: ctx.actorId ?? null,
      },
      update: {
        realmId,
        externalId: invoice.invoiceId,
        syncToken: "",
        status: "posted",
        postedById: ctx.actorId ?? null,
      },
    });

    await tx.auditLog.create({
      data: {
        actorId: ctx.actorId ?? null,
        action: ctx.reexport ? "report.xero_repost" : "report.xero_post",
        targetType: "ExpenseReport",
        targetId: reportId,
        detail: { externalId: invoice.invoiceId },
      },
    });
  });

  return { reportId, ok: true, externalId: invoice.invoiceId, externalUrl: invoiceDeepLink(invoice.invoiceId) };
}

// ---- adapter factory ----------------------------------------------------------------------

export function buildAdapter(getClient: GetClient): LiveExportAdapter {
  return {
    id: "xero-online",
    label: "Xero (live sync)",
    kind: "live",
    configSchema,
    validateConfig,

    async post(reportIds: string[], ctx: ExportContext): Promise<PostResult[]> {
      const cfg = ctx.config as XeroLiveConfig;
      // Client + realmId are resolved lazily and shared across the batch (one connection for the
      // whole call), but each report is otherwise isolated — one report's failure (mapping,
      // validation, a transient createInvoice error) becomes its own ok:false PostResult and
      // never aborts the others.
      const shared: { client?: XeroClient; realmId?: string } = {};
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
      // when ctx.actorId is set, and NOTHING is touched (no voidInvoice, no ref delete, no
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
      if (!ref) throw new Error(`no Xero export to void for report ${reportId}`);

      const client = await getClient();
      // The client sets Status VOIDED and swallows an already-voided/deleted fault as success,
      // so anything that throws here is a real failure and is surfaced (our side is untouched).
      await client.voidInvoice(ref.externalId);

      await db.$transaction(async (tx) => {
        await tx.accountingExportRef.delete({ where: { id: ref.id } });
        await tx.expenseReport.update({ where: { id: reportId }, data: { exportedAt: null } });
        await tx.auditLog.create({
          data: {
            actorId: ctx.actorId ?? null,
            action: "report.xero_void",
            targetType: "ExpenseReport",
            targetId: reportId,
            detail: { externalId: ref.externalId },
          },
        });
      });
    },
  };
}

// Production wiring: the real Xero client bound to the single stored Xero connection.
export const xeroOnlineAdapter: LiveExportAdapter = buildAdapter(() => xeroClientForActiveConnection());
