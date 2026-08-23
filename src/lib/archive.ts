import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ZipArchive } from "archiver";
import { ArchiveBundle, ArchiveStatus, Prisma, ReportStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { enqueueBuildArchive } from "@/lib/queue";
import { itcByPeriod } from "@/lib/finance";
import { toCsv, type CsvColumn } from "@/lib/csv";
import { redactAuditDetail } from "@/lib/redact";

export function archiveDir(): string {
  return path.resolve(process.env.ARCHIVE_DIR ?? "./data/archives");
}

function isoOrEmpty(d: Date | null): string {
  return d ? d.toISOString() : "";
}

function dateOnlyOrEmpty(d: Date | null): string {
  return d ? d.toISOString().slice(0, 10) : "";
}

/**
 * Creates the next-version PENDING row for `year` (never overwrites a prior version —
 * bundles are immutable) and audits `archive.generate` in the same transaction, then
 * enqueues the build job after commit (established enqueue-after-transaction pattern, see
 * submitReport/createReceiptFromUpload). Version allocation retries on a unique-constraint
 * race (two concurrent requests for the same year) rather than failing outright.
 */
export async function requestArchive(actorId: string, year: number): Promise<ArchiveBundle> {
  let bundle: ArchiveBundle | undefined;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      bundle = await db.$transaction(async (tx) => {
        const latest = await tx.archiveBundle.findFirst({ where: { year }, orderBy: { version: "desc" } });
        const version = (latest?.version ?? 0) + 1;
        const created = await tx.archiveBundle.create({
          data: { year, version, status: ArchiveStatus.PENDING, requestedById: actorId },
        });
        await tx.auditLog.create({
          data: {
            actorId,
            action: "archive.generate",
            targetType: "ArchiveBundle",
            targetId: created.id,
            detail: { year, version },
          },
        });
        return created;
      });
      break;
    } catch (err) {
      const isVersionRace = err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
      if (isVersionRace && attempt < 4) continue;
      throw err;
    }
  }
  if (!bundle) throw new Error("could not allocate an archive version");

  await enqueueBuildArchive(bundle.id);
  return bundle;
}

// --- CSV column definitions (reused across builds; RFC4180/BOM/injection-guard via toCsv) ---

const REPORT_COLUMNS: CsvColumn[] = [
  { key: "id", label: "Report ID" },
  { key: "name", label: "Report Name" },
  { key: "status", label: "Status" },
  { key: "ownerName", label: "Owner" },
  { key: "ownerEmail", label: "Owner Email" },
  { key: "approverName", label: "Approver" },
  { key: "submittedAt", label: "Submitted At" },
  { key: "decidedAt", label: "Decided At" },
  { key: "approverComment", label: "Approver Comment" },
  { key: "sageExportedAt", label: "Sage Exported At" },
  { key: "paidAt", label: "Paid At" },
  { key: "paidByName", label: "Paid By" },
  { key: "receiptCount", label: "Receipt Count" },
  { key: "totalCad", label: "Total (CAD)" },
  { key: "entityNames", label: "Entity" },
  { key: "departmentName", label: "Department" },
];

const RECEIPT_COLUMNS: CsvColumn[] = [
  { key: "id", label: "Receipt ID" },
  { key: "reportId", label: "Report ID" },
  { key: "reportName", label: "Report Name" },
  { key: "ownerName", label: "Owner" },
  { key: "ownerEmail", label: "Owner Email" },
  { key: "merchant", label: "Merchant" },
  { key: "merchantNormalized", label: "Merchant (Normalized)" },
  { key: "purchaseDate", label: "Purchase Date" },
  { key: "jurisdiction", label: "Jurisdiction" },
  { key: "currency", label: "Currency" },
  { key: "total", label: "Total" },
  { key: "homeAmount", label: "Total (CAD)" },
  { key: "categoryName", label: "Category" },
  { key: "reason", label: "Reason" },
  { key: "source", label: "Source" },
  { key: "scanStatus", label: "Scan Status" },
  { key: "fxRate", label: "FX Rate" },
  { key: "fxRateDate", label: "FX Rate Date" },
  { key: "fxProvider", label: "FX Provider" },
  { key: "fxManual", label: "FX Manual" },
  { key: "taxTypes", label: "Tax Types (CAD)" },
  { key: "taxTotal", label: "Tax Total (CAD)" },
  { key: "taxReclaimableTotal", label: "Reclaimable Tax (CAD)" },
  { key: "createdAt", label: "Created At" },
  { key: "entityName", label: "Entity" },
  { key: "departmentName", label: "Department" },
];

const AUDIT_COLUMNS: CsvColumn[] = [
  { key: "id", label: "Audit ID" },
  { key: "createdAt", label: "Timestamp" },
  { key: "actorName", label: "Actor" },
  { key: "actorEmail", label: "Actor Email" },
  { key: "action", label: "Action" },
  { key: "targetType", label: "Target Type" },
  { key: "targetId", label: "Target ID" },
  { key: "detail", label: "Detail" },
];

const ITC_COLUMNS: CsvColumn[] = [
  { key: "period", label: "Period" },
  { key: "gstHst", label: "GST/HST" },
  { key: "qst", label: "QST" },
  { key: "total", label: "Total" },
  { key: "receiptCount", label: "Receipt Count" },
];

type ZipEntry = { name: string; data: Buffer };

// Streams entries into a zip at `filePath` via archiver, resolving once the output file
// descriptor has actually closed (not merely once finalize()'s promise resolves) so the
// caller's subsequent fs.statSync(filePath) sees the complete file.
function writeZip(filePath: string, entries: ZipEntry[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(filePath);
    const archive = new ZipArchive({ zlib: { level: 9 } });
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    archive.on("error", fail);
    archive.on("warning", (err) => console.warn("[archive] zip warning:", err));
    output.on("error", fail);
    output.on("close", () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    archive.pipe(output);
    for (const e of entries) archive.append(e.data, { name: e.name });
    archive.finalize().catch(fail);
  });
}

/**
 * Builds bundle `bundleId`'s zip: reports.csv/receipts.csv/audit-log.csv/itc-summary.csv,
 * images/<receiptId>.<ext> for every receipt whose file exists on disk, and manifest.json
 * (counts + per-file sha256/bytes). Year scope (binding): reports whose `decidedAt` falls in
 * that UTC calendar year, APPROVED or REJECTED (audit wants both) + those reports' receipts;
 * audit-log.csv is that year's *entire* AuditLog activity trail (createdAt in-year), not just
 * report-related entries. A missing receipt image is recorded in manifest.missingImages and
 * skipped — it does not fail the build. Sets BUILDING immediately, then READY (with
 * path/sizeBytes/manifestSha256) on success or FAILED on any other throw.
 */
export async function buildArchiveBundle(bundleId: string): Promise<void> {
  const bundle = await db.archiveBundle.update({
    where: { id: bundleId },
    data: { status: ArchiveStatus.BUILDING },
  });

  try {
    const { year, version } = bundle;
    const from = new Date(Date.UTC(year, 0, 1));
    const to = new Date(Date.UTC(year, 11, 31, 23, 59, 59, 999));

    const reports = await db.expenseReport.findMany({
      where: { decidedAt: { gte: from, lte: to }, status: { in: [ReportStatus.APPROVED, ReportStatus.REJECTED] } },
      include: {
        // department (Plan 13 Task 2) is per-user, so a report's single Department column
        // resolves unambiguously via its one owner.
        owner: { select: { displayName: true, email: true, department: { select: { name: true } } } },
        paidBy: { select: { displayName: true } },
        // entity (Plan 13 Task 2) is per-RECEIPT, so a report spanning receipts on more than
        // one entity has no single value - reportRows below joins the distinct names.
        receipts: { select: { total: true, homeAmount: true, entity: { select: { name: true } } } },
      },
      orderBy: { decidedAt: "asc" },
    });
    const reportIds = reports.map((r) => r.id);

    // ExpenseReport has no persisted "decided by" column — the decider is only recorded as
    // the actorId on the report.approve/report.reject/report.auto_approved audit entry.
    // report.auto_approved (Plan 12) has actorId: null by design — the policy decided, not
    // a person — so it renders as the fixed "Automatic (policy)" string (spec: audit
    // surfaces show the approver as the policy, not a person).
    const decisionAudits = reportIds.length
      ? await db.auditLog.findMany({
          where: {
            targetType: "ExpenseReport",
            targetId: { in: reportIds },
            action: { in: ["report.approve", "report.reject", "report.auto_approved"] },
            // orderBy below: the loop is last-write-wins, so ascending createdAt makes
            // the CURRENT decision (latest row) the one that lands - without it a
            // reject->reopen->auto-approve history could name the human rejector.
          },
          include: { actor: { select: { displayName: true } } },
        })
      : [];
    const approverByReport = new Map<string, string>();
    for (const a of decisionAudits) {
      if (a.action === "report.auto_approved") approverByReport.set(a.targetId, "Automatic (policy)");
      else if (a.actor) approverByReport.set(a.targetId, a.actor.displayName);
    }

    const receipts = reportIds.length
      ? await db.receipt.findMany({
          where: { reportId: { in: reportIds } },
          include: {
            owner: { select: { displayName: true, email: true, department: { select: { name: true } } } },
            category: { select: { name: true } },
            report: { select: { name: true } },
            entity: { select: { name: true } },
            taxes: true,
          },
          orderBy: { createdAt: "asc" },
        })
      : [];

    const auditEntries = await db.auditLog.findMany({
      where: { createdAt: { gte: from, lte: to } },
      include: { actor: { select: { displayName: true, email: true } } },
      orderBy: { createdAt: "asc" },
    });

    const itc = await itcByPeriod(year);

    const reportRows = reports.map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      ownerName: r.owner.displayName,
      ownerEmail: r.owner.email,
      approverName: approverByReport.get(r.id) ?? "",
      submittedAt: isoOrEmpty(r.submittedAt),
      decidedAt: isoOrEmpty(r.decidedAt),
      approverComment: r.approverComment ?? "",
      sageExportedAt: isoOrEmpty(r.sageExportedAt),
      paidAt: isoOrEmpty(r.paidAt),
      paidByName: r.paidBy?.displayName ?? "",
      receiptCount: r.receipts.length,
      totalCad: r.receipts.reduce((sum, x) => sum + Number(x.homeAmount ?? x.total ?? 0), 0).toFixed(2),
      // Entity is per-receipt, not per-report - a report whose receipts all share one entity
      // (the common case) renders that single name; a report spanning more than one renders
      // the distinct set, sorted, joined with "; " so it stays a single CSV field rather than
      // silently picking just one and losing information.
      entityNames: [...new Set(r.receipts.map((x) => x.entity.name))].sort().join("; "),
      departmentName: r.owner.department?.name ?? "",
    }));

    const receiptRows = receipts.map((rc) => {
      const taxTotal = rc.taxes.reduce((sum, t) => sum + Number(t.homeAmount ?? t.amount), 0);
      const taxReclaimableTotal = rc.taxes
        .filter((t) => t.reclaimable)
        .reduce((sum, t) => sum + Number(t.homeAmount ?? t.amount), 0);
      return {
        id: rc.id,
        reportId: rc.reportId ?? "",
        reportName: rc.report?.name ?? "",
        ownerName: rc.owner.displayName,
        ownerEmail: rc.owner.email,
        merchant: rc.merchant ?? "",
        merchantNormalized: rc.merchantNormalized ?? "",
        purchaseDate: dateOnlyOrEmpty(rc.purchaseDate),
        jurisdiction: rc.jurisdiction ?? "",
        currency: rc.currency ?? "",
        total: rc.total !== null ? Number(rc.total).toFixed(2) : "",
        homeAmount: rc.homeAmount !== null ? Number(rc.homeAmount).toFixed(2) : "",
        categoryName: rc.category?.name ?? "",
        reason: rc.reason ?? "",
        source: rc.source,
        scanStatus: rc.scanStatus,
        fxRate: rc.fxRate !== null ? Number(rc.fxRate).toString() : "",
        fxRateDate: dateOnlyOrEmpty(rc.fxRateDate),
        fxProvider: rc.fxProvider ?? "",
        fxManual: rc.fxManual ? "true" : "false",
        // Plan 16 Task 4: a `~` prefix marks a back-computed (inferred) row so the audit
        // package can distinguish an estimate from receipt-printed tax at a glance, e.g.
        // "~GST:0.48" vs. the unprefixed "GST:1.43" for a receipt-printed amount.
        taxTypes: rc.taxes.map((t) => `${t.inferred ? "~" : ""}${t.type}:${Number(t.homeAmount ?? t.amount).toFixed(2)}`).join(";"),
        taxTotal: taxTotal.toFixed(2),
        taxReclaimableTotal: taxReclaimableTotal.toFixed(2),
        createdAt: rc.createdAt.toISOString(),
        entityName: rc.entity.name,
        departmentName: rc.owner.department?.name ?? "",
      };
    });

    const auditRows = auditEntries.map((a) => ({
      id: a.id,
      createdAt: a.createdAt.toISOString(),
      actorName: a.actor?.displayName ?? "",
      actorEmail: a.actor?.email ?? "",
      action: a.action,
      targetType: a.targetType,
      targetId: a.targetId,
      // M6: mask PII (phone/email/from/to) and strip provider error bodies before this
      // audit-log.csv ships to an external accountant/CRA.
      detail: a.detail !== null && a.detail !== undefined ? JSON.stringify(redactAuditDetail(a.action, a.detail)) : "",
    }));

    const itcRows = itc.map((p) => ({
      period: p.period,
      gstHst: p.gstHst.toFixed(2),
      qst: p.qst.toFixed(2),
      total: p.total.toFixed(2),
      receiptCount: p.receiptCount,
    }));

    const entries: ZipEntry[] = [
      { name: "reports.csv", data: Buffer.from(toCsv(reportRows, REPORT_COLUMNS), "utf-8") },
      { name: "receipts.csv", data: Buffer.from(toCsv(receiptRows, RECEIPT_COLUMNS), "utf-8") },
      { name: "audit-log.csv", data: Buffer.from(toCsv(auditRows, AUDIT_COLUMNS), "utf-8") },
      { name: "itc-summary.csv", data: Buffer.from(toCsv(itcRows, ITC_COLUMNS), "utf-8") },
    ];

    let missingImages = 0;
    let includedImages = 0;
    for (const rc of receipts) {
      if (!fs.existsSync(rc.imagePath)) {
        missingImages += 1;
        continue;
      }
      const bytes = fs.readFileSync(rc.imagePath);
      const ext = path.extname(rc.imagePath);
      entries.push({ name: `images/${rc.id}${ext}`, data: bytes });
      includedImages += 1;
    }

    const files: Record<string, { sha256: string; bytes: number }> = {};
    for (const e of entries) {
      files[e.name] = { sha256: crypto.createHash("sha256").update(e.data).digest("hex"), bytes: e.data.length };
    }

    const manifest = {
      year,
      version,
      generatedAt: new Date().toISOString(),
      counts: {
        reports: reports.length,
        receipts: receipts.length,
        images: includedImages,
        auditEntries: auditEntries.length,
      },
      missingImages,
      files,
    };
    const manifestBuffer = Buffer.from(JSON.stringify(manifest, null, 2), "utf-8");
    const manifestSha256 = crypto.createHash("sha256").update(manifestBuffer).digest("hex");
    entries.push({ name: "manifest.json", data: manifestBuffer });

    const dir = archiveDir();
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `expense-archive-${year}-v${version}.zip`);

    await writeZip(filePath, entries);
    const sizeBytes = fs.statSync(filePath).size;

    await db.archiveBundle.update({
      where: { id: bundleId },
      data: { status: ArchiveStatus.READY, path: filePath, sizeBytes, manifestSha256, completedAt: new Date() },
    });
  } catch (err) {
    console.error(`[archive] build failed for bundle ${bundleId}:`, err);
    await db.archiveBundle.update({
      where: { id: bundleId },
      data: { status: ArchiveStatus.FAILED, completedAt: new Date() },
    });
    throw err;
  }
}
