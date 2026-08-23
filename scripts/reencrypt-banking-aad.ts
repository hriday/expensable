// One-time migration (M8): re-encrypt every BankingInfo field WITH GCM AAD bound to its
// owner + column (`${userId}|<field>`), closing the relocation-oracle gap.
//
// Idempotent & backward-read-compatible. For each row/field it decrypts via the read-fallback
// (decryptField tries the AAD first, then retries WITHOUT it, so legacy pre-migration blobs
// still decrypt), then re-encrypts WITH the AAD and writes back. Re-running is SAFE: a
// migrated blob decrypts-with-AAD on the first try and is simply re-encrypted again (a fresh
// IV — no corruption). Rows with all-null fields are skipped.
//
// This script is NOT wired into app boot or CI — run it explicitly:
//   APP_ENCRYPTION_KEY=... DATABASE_URL=... npx tsx scripts/reencrypt-banking-aad.ts
//
// Order (see deploy notes): deploy the AAD-capable code first (read-fallback lets old rows
// keep working), then run this. Rollback: the previous code reads AAD blobs fine only if it
// also has the read-fallback; if rolling back to pre-fallback code, restore the DB from the
// pre-migration snapshot. Take a DB snapshot before running.
import { PrismaClient } from "@prisma/client";
import { encryptField, decryptField } from "../src/lib/crypto";

const db = new PrismaClient();

type Field = "transitNumber" | "institutionNumber" | "accountNumber";
const FIELDS: Field[] = ["transitNumber", "institutionNumber", "accountNumber"];

function aadFor(userId: string, field: Field): string {
  return `${userId}|${field}`;
}

async function main() {
  const rows = await db.bankingInfo.findMany({
    select: { id: true, userId: true, transitNumber: true, institutionNumber: true, accountNumber: true },
  });
  console.log(`[reencrypt-banking-aad] ${rows.length} BankingInfo row(s) to inspect`);

  let migrated = 0;
  let skipped = 0;
  for (const row of rows) {
    const data: Partial<Record<Field, string>> = {};
    let changed = false;
    for (const field of FIELDS) {
      const stored = row[field];
      if (!stored) continue;
      // Read-fallback: works whether `stored` was written with AAD (migrated) or without (legacy).
      const plaintext = decryptField(stored, aadFor(row.userId, field));
      data[field] = encryptField(plaintext, aadFor(row.userId, field));
      changed = true;
    }
    if (!changed) {
      skipped += 1;
      continue;
    }
    await db.bankingInfo.update({ where: { id: row.id }, data });
    migrated += 1;
  }

  console.log(`[reencrypt-banking-aad] done — re-encrypted ${migrated} row(s), skipped ${skipped} empty row(s)`);
}

main()
  .catch((err) => {
    console.error("[reencrypt-banking-aad] FAILED:", err);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
