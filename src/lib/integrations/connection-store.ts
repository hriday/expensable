import { db } from "@/lib/db";
import { encryptField, decryptField } from "@/lib/crypto";

// Encrypted accessor layer over the AccountingConnection model (QuickBooks live-connector,
// M8-style GCM AAD binding: see src/lib/banking.ts's aadFor() for the same pattern). Tokens
// are stored encrypted; NEVER log accessToken/refreshToken plaintext or ciphertext, only
// field names / connection ids when auditing.
const connAad = (id: string, field: "access" | "refresh") => `accountingConnection:${id}:${field}`;

export type Tokens = { accessToken: string; refreshToken: string; accessExpiresAt: Date; refreshExpiresAt?: Date | null };
export type DecryptedConnection = {
  id: string; provider: string; realmId: string;
  accessToken: string; refreshToken: string; accessExpiresAt: Date; refreshExpiresAt: Date | null; status: string;
  orgName: string | null;
};

export async function saveConnection(provider: string, realmId: string, t: Tokens, actorId: string | null, orgName: string | null = null): Promise<{ id: string }> {
  // v1: single connection per provider. A fresh id is needed for the aad, so delete+create
  // (rather than upsert) keeps the aad bound to the row id.
  await db.accountingConnection.deleteMany({ where: { provider } });
  const created = await db.accountingConnection.create({
    data: {
      provider, realmId, accessToken: "", refreshToken: "", accessExpiresAt: t.accessExpiresAt,
      refreshExpiresAt: t.refreshExpiresAt ?? null, status: "connected", connectedById: actorId, orgName,
    },
  });
  await updateTokensRow(created.id, t);
  return { id: created.id };
}

async function updateTokensRow(id: string, t: Tokens) {
  return db.accountingConnection.update({
    where: { id },
    data: {
      accessToken: encryptField(t.accessToken, connAad(id, "access")),
      refreshToken: encryptField(t.refreshToken, connAad(id, "refresh")),
      accessExpiresAt: t.accessExpiresAt,
      refreshExpiresAt: t.refreshExpiresAt ?? null,
      status: "connected",
    },
  });
}

// Rotates the refresh token atomically (single Prisma update) — used after a refresh-token
// grant, which QuickBooks rotates on every use.
export const updateTokens = updateTokensRow;

export async function getConnection(provider: string): Promise<DecryptedConnection | null> {
  const row = await db.accountingConnection.findFirst({ where: { provider } });
  if (!row) return null;
  return {
    id: row.id, provider: row.provider, realmId: row.realmId, status: row.status,
    accessExpiresAt: row.accessExpiresAt, refreshExpiresAt: row.refreshExpiresAt, orgName: row.orgName,
    accessToken: decryptField(row.accessToken, connAad(row.id, "access")),
    refreshToken: decryptField(row.refreshToken, connAad(row.id, "refresh")),
  };
}

export async function markExpired(id: string): Promise<void> {
  await db.accountingConnection.update({ where: { id }, data: { status: "expired" } });
}

export async function disconnect(provider: string): Promise<void> {
  await db.accountingConnection.deleteMany({ where: { provider } });
}
