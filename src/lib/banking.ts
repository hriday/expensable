import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { BankingInfo } from "@prisma/client";
import { db } from "@/lib/db";
import { assertUploadSizeOk, extensionForUploadType, normalizeUploadBytes } from "@/lib/receipt-files";
import { encryptField, decryptField, encryptBlob } from "@/lib/crypto";

export function bankingDir(): string {
  return path.resolve(process.env.BANKING_DIR ?? "./data/banking");
}

// M8: bind each banking ciphertext to its owner + column, defeating the relocation oracle.
function aadFor(userId: string, field: "transitNumber" | "institutionNumber" | "accountNumber"): string {
  return `${userId}|${field}`;
}

// Owner can always view their own banking info/image; FINANCE/ADMIN can view any.
// Callers should map a `false` result to a 404 (not 403) so existence isn't leaked to
// unauthorized users — same contract as canAccessReceipt.
export function canAccessBanking(ownerId: string, actor: { id: string; role: string }): boolean {
  return ownerId === actor.id || actor.role === "FINANCE" || actor.role === "ADMIN";
}

export async function storeChequeUpload(
  userId: string,
  file: { name: string; type: string; bytes: Buffer }
): Promise<{ absolutePath: string; storedName: string; bytes: Buffer }> {
  assertUploadSizeOk(file.bytes);
  const ext = extensionForUploadType(file.type);
  if (!ext) throw new Error(`unsupported file type: ${file.type || "unknown"}`);

  const bytes = await normalizeUploadBytes(file.type, file.bytes, ext);

  const storedName = `${crypto.randomUUID()}${ext}`;
  const userDir = path.join(bankingDir(), path.basename(userId));
  const absolutePath = path.join(userDir, storedName);
  const containingDir = bankingDir() + path.sep;
  if (!absolutePath.startsWith(containingDir)) throw new Error("invalid storage path");
  fs.mkdirSync(userDir, { recursive: true });
  // H4: encrypt the cheque bytes at rest — the MICR line carries the same account numbers we
  // AES-GCM-encrypt in the DB, so a filesystem/backup read must not yield them in plaintext.
  // The serve path (and scan path via the returned plaintext `bytes`) decrypts on read.
  fs.writeFileSync(absolutePath, encryptBlob(bytes));
  // Return the plaintext-normalized bytes so the caller can scan without re-reading (and
  // decrypting) the file it just wrote.
  return { absolutePath, storedName, bytes };
}

// Creates or replaces the BankingInfo row's cheque image. A fresh upload always resets
// any previously confirmed numbers — the user must re-confirm against the new image.
export async function recordChequeUpload(userId: string, imagePath: string): Promise<BankingInfo> {
  return db.$transaction(async (tx) => {
    const row = await tx.bankingInfo.upsert({
      where: { userId },
      create: { userId, chequeImagePath: imagePath },
      update: { chequeImagePath: imagePath, transitNumber: null, institutionNumber: null, accountNumber: null, confirmedAt: null },
    });
    await tx.auditLog.create({
      data: {
        actorId: userId,
        action: "banking.update",
        targetType: "BankingInfo",
        targetId: row.id,
        detail: { changed: ["chequeImagePath"] },
      },
    });
    return row;
  });
}

export type BankingNumbers = {
  transitNumber: string;
  institutionNumber: string;
  accountNumber: string;
};

const TRANSIT_RE = /^\d{5}$/;
const INSTITUTION_RE = /^\d{3}$/;
const ACCOUNT_RE = /^\d{5,12}$/;

export function validateBankingNumbers(patch: BankingNumbers): void {
  if (!TRANSIT_RE.test(patch.transitNumber)) throw new Error("invalid transit number: must be 5 digits");
  if (!INSTITUTION_RE.test(patch.institutionNumber)) throw new Error("invalid institution number: must be 3 digits");
  if (!ACCOUNT_RE.test(patch.accountNumber)) throw new Error("invalid account number: must be 5-12 digits");
}

// Confirms (and encrypts) the user's banking numbers. Requires a BankingInfo row to
// already exist (created by recordChequeUpload) — a void cheque must be uploaded first.
export async function confirmBanking(userId: string, patch: BankingNumbers): Promise<BankingInfo> {
  validateBankingNumbers(patch);

  const existing = await db.bankingInfo.findUnique({ where: { userId } });
  if (!existing) throw new Error("not found: upload a void cheque before confirming banking info");

  // Audit which fields changed by NAME only — never the numbers themselves.
  const changed: string[] = ["transitNumber", "institutionNumber", "accountNumber", "confirmedAt"];

  return db.$transaction(async (tx) => {
    const row = await tx.bankingInfo.update({
      where: { userId },
      data: {
        transitNumber: encryptField(patch.transitNumber, aadFor(userId, "transitNumber")),
        institutionNumber: encryptField(patch.institutionNumber, aadFor(userId, "institutionNumber")),
        accountNumber: encryptField(patch.accountNumber, aadFor(userId, "accountNumber")),
        confirmedAt: new Date(),
      },
    });
    await tx.auditLog.create({
      data: {
        actorId: userId,
        action: "banking.update",
        targetType: "BankingInfo",
        targetId: row.id,
        detail: { changed },
      },
    });
    return row;
  });
}

export type OwnBankingView = {
  hasImage: boolean;
  transitNumber: string | null;
  institutionNumber: string | null;
  accountNumber: string | null;
  confirmedAt: Date | null;
};

// getOwnBanking decrypts the owner's own numbers to plaintext and returns them in a response,
// so (H3) it writes a `banking.view` self-view audit row on every call. AAD read-fallback keeps
// legacy (pre-migration, no-AAD) rows decrypting.
export async function getOwnBanking(userId: string): Promise<OwnBankingView | null> {
  const row = await db.bankingInfo.findUnique({ where: { userId } });
  if (!row) return null;
  const view: OwnBankingView = {
    hasImage: !!row.chequeImagePath,
    transitNumber: row.transitNumber ? decryptField(row.transitNumber, aadFor(userId, "transitNumber")) : null,
    institutionNumber: row.institutionNumber ? decryptField(row.institutionNumber, aadFor(userId, "institutionNumber")) : null,
    accountNumber: row.accountNumber ? decryptField(row.accountNumber, aadFor(userId, "accountNumber")) : null,
    confirmedAt: row.confirmedAt,
  };
  await db.auditLog.create({
    data: { actorId: userId, action: "banking.view", targetType: "BankingInfo", targetId: row.id, detail: { self: true } },
  });
  return view;
}

// H3: masked summary — no full account/transit/institution numbers cross the response. FINANCE
// gets last-3 of the account (derived server-side) to disambiguate; full numbers require the
// per-user reveal endpoint, which audits each disclosure.
export type FinanceBankingSummaryRow = {
  userId: string;
  displayName: string;
  email: string;
  confirmedAt: Date | null;
  hasImage: boolean;
  accountLast3: string | null;
};

function last3(value: string): string {
  return value.length <= 3 ? value : value.slice(-3);
}

export async function listBankingSummaryForFinance(): Promise<FinanceBankingSummaryRow[]> {
  const rows = await db.bankingInfo.findMany({
    include: { user: { select: { displayName: true, email: true } } },
    orderBy: { updatedAt: "desc" },
  });
  return rows.map((r) => ({
    userId: r.userId,
    displayName: r.user.displayName,
    email: r.user.email,
    confirmedAt: r.confirmedAt,
    hasImage: !!r.chequeImagePath,
    // Decrypt only to derive the last-3 mask; the full number never leaves this function.
    accountLast3: r.accountNumber ? last3(decryptField(r.accountNumber, aadFor(r.userId, "accountNumber"))) : null,
  }));
}

export type FinanceBankingRow = {
  userId: string;
  displayName: string;
  email: string;
  confirmedAt: Date | null;
  hasImage: boolean;
  transitNumber: string | null;
  institutionNumber: string | null;
  accountNumber: string | null;
};

// H3: full decrypted numbers for ONE user, written to a response — audits `banking.view` with
// actor (finance user) + target (the disclosed user) on every call. Returns null when the user
// has no banking row (caller maps to 404).
export async function revealBankingForFinance(actorId: string, targetUserId: string): Promise<FinanceBankingRow | null> {
  const r = await db.bankingInfo.findUnique({
    where: { userId: targetUserId },
    include: { user: { select: { displayName: true, email: true } } },
  });
  if (!r) return null;
  const view: FinanceBankingRow = {
    userId: r.userId,
    displayName: r.user.displayName,
    email: r.user.email,
    confirmedAt: r.confirmedAt,
    hasImage: !!r.chequeImagePath,
    transitNumber: r.transitNumber ? decryptField(r.transitNumber, aadFor(r.userId, "transitNumber")) : null,
    institutionNumber: r.institutionNumber ? decryptField(r.institutionNumber, aadFor(r.userId, "institutionNumber")) : null,
    accountNumber: r.accountNumber ? decryptField(r.accountNumber, aadFor(r.userId, "accountNumber")) : null,
  };
  await db.auditLog.create({
    data: { actorId, action: "banking.view", targetType: "BankingInfo", targetId: r.id, detail: { targetUserId } },
  });
  return view;
}

// F1 (Plan 23 batch 6 fix): the void-cheque IMAGE shows the full MICR transit/institution/account
// numbers, so a FINANCE/ADMIN fetching ANOTHER user's image discloses direct-deposit numbers just
// like the numbers reveal — and must leave the same forensic trace. Writes a `banking.view` audit
// row (actor = the requester, target = the image owner), mirroring revealBankingForFinance. Owner
// viewing their OWN image is NOT audited here (only cross-user disclosure).
export async function logBankingImageView(actorId: string, targetUserId: string, bankingId: string): Promise<void> {
  await db.auditLog.create({
    data: {
      actorId,
      action: "banking.view",
      targetType: "BankingInfo",
      targetId: bankingId,
      detail: { targetUserId, via: "image" },
    },
  });
}
