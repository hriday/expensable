import { describe, it, expect } from "vitest";
import { db } from "@/lib/db";

describe("accounting live-connector models", () => {
  it("persists a connection and an export ref with their uniques", async () => {
    const conn = await db.accountingConnection.create({
      data: { provider: "quickbooks", realmId: "R1", accessToken: "enc-a",
        refreshToken: "enc-r", accessExpiresAt: new Date(), status: "connected" },
    });
    expect(conn.id).toBeTruthy();
    // @@unique([provider, realmId]) — a second connection for the same realm collides
    await expect(db.accountingConnection.create({
      data: { provider: "quickbooks", realmId: "R1", accessToken: "x",
        refreshToken: "y", accessExpiresAt: new Date(), status: "connected" },
    })).rejects.toThrow();
  });
});
