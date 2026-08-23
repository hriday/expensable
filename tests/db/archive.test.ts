import { describe, it, expect, afterAll, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { PrismaClient, ReceiptSource, ReportStatus, Role, TaxType } from "@prisma/client";
import { Worker } from "bullmq";
import { requestArchive, buildArchiveBundle } from "@/lib/archive";
import { QUEUE_BUILD_ARCHIVE, connectionOptions, closeQueues } from "@/lib/queue";
import { defaultEntityId } from "@/lib/dimensions";

const db = new PrismaClient();

let origArchiveDir: string | undefined;
let tmpArchiveDir: string;

beforeEach(() => {
  origArchiveDir = process.env.ARCHIVE_DIR;
  tmpArchiveDir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-test-"));
  process.env.ARCHIVE_DIR = tmpArchiveDir;
});

afterEach(() => {
  if (origArchiveDir === undefined) delete process.env.ARCHIVE_DIR;
  else process.env.ARCHIVE_DIR = origArchiveDir;
  fs.rmSync(tmpArchiveDir, { recursive: true, force: true });
});

// ArchiveBundle.requestedById is a required (RESTRICT) FK to User, unlike the nullable
// FKs other fixtures leave behind (AuditLog.actorId, ExpenseReport.paidById) — a bundle
// row left dangling here would block later test files' broad `deleteMany({ role:
// Role.FINANCE })` cleanups (see email-job.test.ts). Track every bundle this file creates
// and delete them before disconnecting so no other file's user cleanup gets blocked.
const createdBundleIds: string[] = [];

afterAll(async () => {
  if (createdBundleIds.length) {
    await db.archiveBundle.deleteMany({ where: { id: { in: createdBundleIds } } });
  }
  await db.$disconnect();
  await closeQueues();
});

let yearCounter = 0;
function nextYear(): number {
  // A distinctive, monotonically-unique-per-run band far from any other fixture year used
  // elsewhere in the suite (e.g. sage.test.ts's 2031) so archive.test.ts's year-scoped
  // queries never pick up rows created by other test files sharing this DB.
  yearCounter += 1;
  return 2300 + yearCounter;
}

async function mkUser(tag: string, role: Role = Role.EMPLOYEE, overrides: Record<string, unknown> = {}) {
  return db.user.create({
    data: {
      entraOid: `arc-${tag}-${Date.now()}-${Math.random()}`,
      email: `arc-${tag}-${Date.now()}-${Math.random()}@arc.test`,
      displayName: tag,
      role,
      ...overrides,
    },
  });
}

async function mkCategory(tag: string) {
  return db.category.create({
    data: { name: `arc-cat-${tag}-${Date.now()}-${Math.random()}`, description: tag },
  });
}

function uniqueCode(prefix: string): string {
  return `${prefix}${Math.floor(Math.random() * 1_000_000)}`;
}

async function mkEntity(tag: string) {
  return db.entity.create({
    data: { name: `arc-entity-${tag}-${Date.now()}-${Math.random()}`, code: uniqueCode("AE") },
  });
}

async function mkDepartment(tag: string) {
  return db.department.create({
    data: { code: uniqueCode("AD"), name: `arc-dept-${tag}-${Date.now()}-${Math.random()}` },
  });
}

function writeTmpImage(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.from(`fake-image-bytes-${name}-${Math.random()}`));
  return p;
}

function sha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

async function drainOneBuildArchiveJob(timeoutMs = 1500): Promise<string | null> {
  return new Promise((resolve) => {
    const worker = new Worker(
      QUEUE_BUILD_ARCHIVE,
      async (job) => {
        resolve(job.data.bundleId);
        await worker.close();
      },
      { connection: connectionOptions() }
    );
    setTimeout(() => resolve(null), timeoutMs);
  });
}

describe("requestArchive", () => {
  it("creates the first PENDING version, audits archive.generate, and enqueues the build job", async () => {
    const finance = await mkUser("req-finance", Role.FINANCE);
    const year = nextYear();

    const bundle = await requestArchive(finance.id, year);
    createdBundleIds.push(bundle.id);
    expect(bundle.version).toBe(1);
    expect(bundle.status).toBe("PENDING");
    expect(bundle.year).toBe(year);

    const log = await db.auditLog.findFirst({ where: { targetId: bundle.id, action: "archive.generate" } });
    expect(log).not.toBeNull();
    expect(log!.actorId).toBe(finance.id);
    expect(log!.detail).toEqual({ year, version: 1 });

    const jobBundleId = await drainOneBuildArchiveJob();
    expect(jobBundleId).toBe(bundle.id);
  });

  it("a second request for the same year creates version 2 without touching version 1 (bundles are immutable)", async () => {
    const finance = await mkUser("req-v2-finance", Role.FINANCE);
    const year = nextYear();

    const first = await requestArchive(finance.id, year);
    createdBundleIds.push(first.id);
    await drainOneBuildArchiveJob();
    const second = await requestArchive(finance.id, year);
    createdBundleIds.push(second.id);
    await drainOneBuildArchiveJob();

    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    expect(second.id).not.toBe(first.id);

    const rows = await db.archiveBundle.findMany({ where: { year }, orderBy: { version: "asc" } });
    expect(rows.map((r) => r.version)).toEqual([1, 2]);
  });
});

describe("buildArchiveBundle", () => {
  it("zips the year's decided reports/receipts/audit trail/ITC summary with a verifiable manifest, tolerating a missing receipt image", async () => {
    const year = nextYear();
    const from = new Date(Date.UTC(year, 3, 15));
    const outOfYearPrev = new Date(Date.UTC(year - 1, 11, 31, 23, 59, 59, 999));
    const outOfYearNext = new Date(Date.UTC(year + 1, 0, 1, 0, 0, 0, 0));

    const manager = await mkUser("manager", Role.EMPLOYEE);
    const finance = await mkUser("finance", Role.FINANCE);
    const dept1 = await mkDepartment("owner1");
    const owner1 = await mkUser("owner1", Role.EMPLOYEE, { managerId: manager.id, departmentId: dept1.id });
    const owner2 = await mkUser("owner2", Role.EMPLOYEE, { managerId: manager.id });
    const category = await mkCategory("meals");
    const secondEntity = await mkEntity("second");
    const imgDir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-images-"));

    // In-scope: APPROVED report with 2 receipts (one real image, one missing on disk) and a
    // formula-injection-attempting merchant name.
    const approvedReport = await db.expenseReport.create({
      data: { name: "Approved Trip", ownerId: owner1.id, status: ReportStatus.APPROVED, decidedAt: from },
    });
    await db.auditLog.create({
      data: {
        actorId: manager.id,
        action: "report.approve",
        targetType: "ExpenseReport",
        targetId: approvedReport.id,
        detail: { decision: "APPROVED" },
        createdAt: from,
      },
    });
    const presentImagePath = writeTmpImage(imgDir, "present.jpg");
    const presentReceipt = await db.receipt.create({
      data: {
        ownerId: owner1.id,
        reportId: approvedReport.id,
        imagePath: presentImagePath,
        source: ReceiptSource.WEB,
        entityId: await defaultEntityId(),
        merchant: "=cmd|' /C calc'!A1", // formula-injection attempt — must come out guarded
        currency: "CAD",
        total: "112.43",
        homeAmount: "112.43",
        categoryId: category.id,
        reason: "Client dinner",
        // Plan 16 Task 4: a real (printed) HST row alongside an inferred one, so the
        // receipts.csv assertions below can pin the `~` marker distinguishing them.
        taxes: {
          create: [
            { type: TaxType.HST, amount: "12.43", homeAmount: "12.43", reclaimable: true },
            { type: TaxType.GST, amount: "1.00", homeAmount: "1.00", reclaimable: true, inferred: true },
          ],
        },
      },
    });
    const missingReceipt = await db.receipt.create({
      data: {
        ownerId: owner1.id,
        reportId: approvedReport.id,
        imagePath: path.join(imgDir, "does-not-exist.jpg"),
        source: ReceiptSource.WEB,
        entityId: secondEntity.id,
        merchant: "Missing Image Co",
        currency: "CAD",
        total: "20.00",
        homeAmount: "20.00",
        categoryId: category.id,
        reason: "Taxi",
      },
    });

    // In-scope: REJECTED report with 1 receipt.
    const rejectedReport = await db.expenseReport.create({
      data: {
        name: "Rejected Trip",
        ownerId: owner2.id,
        status: ReportStatus.REJECTED,
        decidedAt: from,
        approverComment: "Not a valid expense",
      },
    });
    await db.auditLog.create({
      data: {
        actorId: manager.id,
        action: "report.reject",
        targetType: "ExpenseReport",
        targetId: rejectedReport.id,
        detail: { decision: "REJECTED" },
        createdAt: from,
      },
    });
    const rejectedImagePath = writeTmpImage(imgDir, "rejected.jpg");
    const rejectedReceipt = await db.receipt.create({
      data: {
        ownerId: owner2.id,
        reportId: rejectedReport.id,
        imagePath: rejectedImagePath,
        source: ReceiptSource.WEB,
        entityId: await defaultEntityId(),
        merchant: "Some Merchant",
        currency: "CAD",
        total: "15.00",
        homeAmount: "15.00",
        categoryId: category.id,
        reason: "Snacks",
      },
    });

    // Out-of-scope: SUBMITTED (never decided) — excluded.
    await db.expenseReport.create({ data: { name: "Still Submitted", ownerId: owner1.id, status: ReportStatus.SUBMITTED, submittedAt: from } });

    // Out-of-scope: APPROVED but decided in the prior calendar year — excluded.
    await db.expenseReport.create({
      data: { name: "Approved Last Year", ownerId: owner1.id, status: ReportStatus.APPROVED, decidedAt: new Date(Date.UTC(year - 1, 5, 1)) },
    });

    // Extra stray audit entries this year, unrelated to any report — audit-log.csv must
    // include the year's *entire* activity trail, not just report-linked entries.
    await db.auditLog.create({
      data: { actorId: finance.id, action: "receipt.edit", targetType: "Receipt", targetId: presentReceipt.id, detail: {}, createdAt: from },
    });
    await db.auditLog.create({
      data: { actorId: null, action: "email.failed", targetType: "ExpenseReport", targetId: approvedReport.id, detail: { to: "x" }, createdAt: from },
    });
    // Boundary: just outside the year on both sides — must NOT be counted.
    await db.auditLog.create({
      data: { actorId: finance.id, action: "boundary.prev", targetType: "ExpenseReport", targetId: approvedReport.id, createdAt: outOfYearPrev },
    });
    await db.auditLog.create({
      data: { actorId: finance.id, action: "boundary.next", targetType: "ExpenseReport", targetId: approvedReport.id, createdAt: outOfYearNext },
    });

    const bundleRow = await db.archiveBundle.create({
      data: { year, version: 1, status: "PENDING", requestedById: finance.id },
    });
    createdBundleIds.push(bundleRow.id);

    await buildArchiveBundle(bundleRow.id);

    const dbBundle = await db.archiveBundle.findUniqueOrThrow({ where: { id: bundleRow.id } });
    expect(dbBundle.status).toBe("READY");
    expect(dbBundle.path).not.toBeNull();
    expect(dbBundle.path).toMatch(new RegExp(`expense-archive-${year}-v1\\.zip$`));
    expect(fs.existsSync(dbBundle.path!)).toBe(true);
    expect(dbBundle.sizeBytes).toBe(fs.statSync(dbBundle.path!).size);
    expect(dbBundle.manifestSha256).toMatch(/^[0-9a-f]{64}$/);

    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-extract-"));
    execFileSync("unzip", ["-o", dbBundle.path!, "-d", extractDir]);

    const manifestBuf = fs.readFileSync(path.join(extractDir, "manifest.json"));
    expect(sha256(manifestBuf)).toBe(dbBundle.manifestSha256);
    const manifest = JSON.parse(manifestBuf.toString("utf-8"));

    expect(manifest.year).toBe(year);
    expect(manifest.version).toBe(1);
    expect(manifest.counts).toEqual({ reports: 2, receipts: 3, images: 2, auditEntries: 4 });
    expect(manifest.missingImages).toBe(1);

    // Every hash/byte-length recorded in the manifest recomputes exactly from the extracted
    // file — this is the tamper-evidence property the whole bundle exists to provide.
    for (const [name, info] of Object.entries(manifest.files) as [string, { sha256: string; bytes: number }][]) {
      const extracted = fs.readFileSync(path.join(extractDir, name));
      expect(sha256(extracted)).toBe(info.sha256);
      expect(extracted.length).toBe(info.bytes);
    }
    expect(Object.keys(manifest.files).sort()).toEqual(
      [
        "reports.csv",
        "receipts.csv",
        "audit-log.csv",
        "itc-summary.csv",
        `images/${presentReceipt.id}.jpg`,
        `images/${rejectedReceipt.id}.jpg`,
      ].sort()
    );
    expect(Object.keys(manifest.files)).not.toContain(`images/${missingReceipt.id}.jpg`);

    // reports.csv: header + 2 data rows, approver/decidedAt/paidAt columns present.
    const reportsCsvRaw = fs.readFileSync(path.join(extractDir, "reports.csv"));
    expect([reportsCsvRaw[0], reportsCsvRaw[1], reportsCsvRaw[2]]).toEqual([0xef, 0xbb, 0xbf]);
    const reportsCsv = reportsCsvRaw.toString("utf-8").replace(/^﻿/, "");
    const reportsLines = reportsCsv.trim().split("\r\n");
    expect(reportsLines).toHaveLength(3); // header + 2 rows
    expect(reportsLines[0]).toContain("Approver");
    expect(reportsLines.some((l) => l.includes("Approved Trip") && l.includes(manager.displayName))).toBe(true);
    expect(reportsLines.some((l) => l.includes("Rejected Trip") && l.includes(manager.displayName))).toBe(true);

    // Entity/Department columns (Plan 13 Task 2). reportsLines[0] carries the header;
    // approvedReport's two receipts are on different entities (default entity + secondEntity)
    // so its Entity cell joins both distinct names; owner1's department resolves too.
    const defaultEntity = await db.entity.findUniqueOrThrow({ where: { id: await defaultEntityId() } });
    expect(reportsLines[0]).toContain("Entity");
    expect(reportsLines[0]).toContain("Department");
    const approvedReportLine = reportsLines.find((l) => l.includes("Approved Trip"))!;
    expect(approvedReportLine).toContain(defaultEntity.name);
    expect(approvedReportLine).toContain(secondEntity.name);
    expect(approvedReportLine).toContain(dept1.name);
    const rejectedReportLine = reportsLines.find((l) => l.includes("Rejected Trip"))!;
    expect(rejectedReportLine).toContain(defaultEntity.name); // rejectedReceipt uses the default entity
    // owner2 has no department assigned — its Department cell is empty, i.e. the row ends
    // right after the (single) entity name with no department text following it.
    expect(rejectedReportLine.endsWith(",")).toBe(true);

    // receipts.csv: header + 3 data rows; the formula-injection merchant is guarded with a
    // leading apostrophe, not left as a live formula trigger.
    const receiptsCsv = fs.readFileSync(path.join(extractDir, "receipts.csv"), "utf-8").replace(/^﻿/, "");
    const receiptsLines = receiptsCsv.trim().split("\r\n");
    expect(receiptsLines).toHaveLength(4); // header + 3 rows
    expect(receiptsCsv).not.toMatch(/(?<!')=cmd\|/); // never appears as a live leading-= formula
    expect(receiptsCsv).toContain("'=cmd|"); // guarded with the injection-defeating leading apostrophe
    expect(receiptsLines[0]).toContain("Entity");
    expect(receiptsLines[0]).toContain("Department");
    // presentReceipt (112.43) is on the default entity with owner1's department; missingReceipt
    // (20.00) is on secondEntity with no department (only owner1 has one, but disambiguate by
    // amount rather than owner to keep this independent of column order).
    const presentLine = receiptsLines.find((l) => l.includes("112.43"))!;
    const missingLine = receiptsLines.find((l) => l.includes("20.00"))!;
    expect(presentLine).toContain(defaultEntity.name);
    expect(presentLine).toContain(dept1.name);
    expect(missingLine).toContain(secondEntity.name);

    // Plan 16 Task 4: taxTypes marks an inferred (back-computed) row with a leading `~`,
    // leaving a receipt-printed row unprefixed — presentReceipt carries one of each.
    expect(presentLine).toContain("~GST:1.00");
    expect(presentLine).toContain("HST:12.43");
    expect(presentLine).not.toContain("~HST:12.43");

    // audit-log.csv: header + exactly the 4 in-year entries (2 decisions + 2 stray), the
    // two boundary entries just outside the year are excluded.
    const auditCsv = fs.readFileSync(path.join(extractDir, "audit-log.csv"), "utf-8").replace(/^﻿/, "");
    const auditLines = auditCsv.trim().split("\r\n");
    expect(auditLines).toHaveLength(5); // header + 4 rows
    expect(auditCsv).not.toContain("boundary.prev");
    expect(auditCsv).not.toContain("boundary.next");
    expect(auditCsv).toContain("report.approve");
    expect(auditCsv).toContain("report.reject");
    expect(auditCsv).toContain("receipt.edit");
    expect(auditCsv).toContain("email.failed");

    // itc-summary.csv: header + 4 quarters, matches itcByPeriod's own shape.
    const itcCsv = fs.readFileSync(path.join(extractDir, "itc-summary.csv"), "utf-8").replace(/^﻿/, "");
    const itcLines = itcCsv.trim().split("\r\n");
    expect(itcLines).toHaveLength(5); // header + 4 quarters

    fs.rmSync(extractDir, { recursive: true, force: true });
    fs.rmSync(imgDir, { recursive: true, force: true });
  });

  it("M6: masks PII (phone/email) and strips provider error bodies in audit-log.csv", async () => {
    const year = nextYear();
    const from = new Date(Date.UTC(year, 5, 1));
    const finance = await mkUser("redact-finance", Role.FINANCE);
    const employee = await mkUser("redact-emp", Role.EMPLOYEE);

    await db.auditLog.create({
      data: { actorId: employee.id, action: "user.phone_verified", targetType: "User", targetId: employee.id, detail: { phone: "+15195554821" }, createdAt: from },
    });
    await db.auditLog.create({
      data: { actorId: employee.id, action: "user.alt_email_added", targetType: "User", targetId: employee.id, detail: { email: "personal@gmail.com" }, createdAt: from },
    });
    await db.auditLog.create({
      data: { actorId: null, action: "report.notify_failed", targetType: "User", targetId: employee.id, detail: { to: "boss@corp.com", subject: "x", error: "SMTP2GO 401: bad api key secret" }, createdAt: from },
    });
    // Field-name-only banking detail must survive untouched (no over-redaction).
    await db.auditLog.create({
      data: { actorId: employee.id, action: "banking.update", targetType: "BankingInfo", targetId: employee.id, detail: { changed: ["accountNumber", "confirmedAt"] }, createdAt: from },
    });

    const bundleRow = await db.archiveBundle.create({
      data: { year, version: 1, status: "PENDING", requestedById: finance.id },
    });
    createdBundleIds.push(bundleRow.id);
    await buildArchiveBundle(bundleRow.id);

    const dbBundle = await db.archiveBundle.findUniqueOrThrow({ where: { id: bundleRow.id } });
    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-redact-"));
    execFileSync("unzip", ["-o", dbBundle.path!, "-d", extractDir]);
    const auditCsv = fs.readFileSync(path.join(extractDir, "audit-log.csv"), "utf-8").replace(/^﻿/, "");

    // Raw PII is gone; masked forms are present.
    expect(auditCsv).not.toContain("5195554821");
    expect(auditCsv).toContain("+1***4821");
    expect(auditCsv).not.toContain("personal@gmail.com");
    expect(auditCsv).toContain("p***@gmail.com");
    expect(auditCsv).not.toContain("boss@corp.com");
    expect(auditCsv).toContain("b***@corp.com");
    // Provider error body stripped.
    expect(auditCsv).not.toContain("bad api key");
    expect(auditCsv).toContain("[redacted]");
    // Banking field names untouched.
    expect(auditCsv).toContain("accountNumber");

    fs.rmSync(extractDir, { recursive: true, force: true });
  });

  it("renders 'Automatic (policy)' in the Approver column for a report.auto_approved report (Plan 12: policy decided, not a person)", async () => {
    const year = nextYear();
    const from = new Date(Date.UTC(year, 3, 15));
    const finance = await mkUser("auto-finance", Role.FINANCE);
    const owner = await mkUser("auto-owner", Role.EMPLOYEE);

    const autoApprovedReport = await db.expenseReport.create({
      data: {
        name: "Auto Approved Trip",
        ownerId: owner.id,
        status: ReportStatus.APPROVED,
        decidedAt: from,
        approverComment: "Auto-approved by policy (≤ $50.00)",
      },
    });
    await db.auditLog.create({
      data: {
        actorId: null,
        action: "report.auto_approved",
        targetType: "ExpenseReport",
        targetId: autoApprovedReport.id,
        detail: { thresholdCad: 50, totalCad: 12.34 },
        createdAt: from,
      },
    });

    const bundleRow = await db.archiveBundle.create({
      data: { year, version: 1, status: "PENDING", requestedById: finance.id },
    });
    createdBundleIds.push(bundleRow.id);

    await buildArchiveBundle(bundleRow.id);

    const dbBundle = await db.archiveBundle.findUniqueOrThrow({ where: { id: bundleRow.id } });
    expect(dbBundle.status).toBe("READY");

    const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), "archive-extract-auto-"));
    execFileSync("unzip", ["-o", dbBundle.path!, "-d", extractDir]);

    const reportsCsv = fs.readFileSync(path.join(extractDir, "reports.csv"), "utf-8").replace(/^﻿/, "");
    const line = reportsCsv.trim().split("\r\n").find((l) => l.includes("Auto Approved Trip"));
    expect(line).toBeDefined();
    expect(line).toContain("Automatic (policy)");

    fs.rmSync(extractDir, { recursive: true, force: true });
  });

  it("sets FAILED (and leaves no READY row) when the build throws after BUILDING", async () => {
    const finance = await mkUser("fail-finance", Role.FINANCE);
    const year = nextYear();

    // Block ARCHIVE_DIR: point it at a path where a plain FILE already exists, so
    // fs.mkdirSync(..., {recursive:true}) throws ENOTDIR partway through the build.
    const blockerParent = fs.mkdtempSync(path.join(os.tmpdir(), "archive-blocked-"));
    const blockedPath = path.join(blockerParent, "blocked-as-dir");
    fs.writeFileSync(blockedPath, "not a directory");
    process.env.ARCHIVE_DIR = blockedPath;

    const bundleRow = await db.archiveBundle.create({
      data: { year, version: 1, status: "PENDING", requestedById: finance.id },
    });
    createdBundleIds.push(bundleRow.id);

    await expect(buildArchiveBundle(bundleRow.id)).rejects.toThrow();

    const dbBundle = await db.archiveBundle.findUniqueOrThrow({ where: { id: bundleRow.id } });
    expect(dbBundle.status).toBe("FAILED");
    expect(dbBundle.completedAt).not.toBeNull();
    expect(dbBundle.path).toBeNull();

    fs.rmSync(blockerParent, { recursive: true, force: true });
  });
});
