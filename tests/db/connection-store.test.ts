import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "node:crypto";
import { db } from "@/lib/db";
import { saveConnection, getConnection, updateTokens, disconnect } from "@/lib/integrations/connection-store";

const origKey = process.env.APP_ENCRYPTION_KEY;

beforeAll(() => {
  process.env.APP_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
});

afterAll(async () => {
  // Leave no row behind — tests/db/accounting-connection.test.ts creates its own
  // quickbooks/R1 connection and isn't guaranteed to run before this file.
  await disconnect("quickbooks");
  process.env.APP_ENCRYPTION_KEY = origKey;
});

const toks = { accessToken: "AT1", refreshToken: "RT1", accessExpiresAt: new Date(Date.now()+3600e3), refreshExpiresAt: new Date(Date.now()+8640000e3) };

describe("connection store", () => {
  it("stores tokens encrypted and round-trips them", async () => {
    await disconnect("quickbooks");
    const conn = await saveConnection("quickbooks", "R1", toks, null);
    const row = await db.accountingConnection.findUnique({ where: { id: conn.id } });
    expect(row!.accessToken).not.toBe("AT1");           // encrypted at rest
    const got = await getConnection("quickbooks");
    expect(got!.accessToken).toBe("AT1");                // decrypts
    expect(got!.refreshToken).toBe("RT1");
  });
  it("rotates the refresh token on updateTokens", async () => {
    const conn = await saveConnection("quickbooks", "R1", toks, null);
    await updateTokens(conn.id, { ...toks, accessToken: "AT2", refreshToken: "RT2" });
    const got = await getConnection("quickbooks");
    expect(got!.accessToken).toBe("AT2");
    expect(got!.refreshToken).toBe("RT2");
  });
});
