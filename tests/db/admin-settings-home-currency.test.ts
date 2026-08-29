import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient, Role } from "@prisma/client";

vi.mock("@/auth", () => ({ auth: vi.fn(), signIn: vi.fn(), signOut: vi.fn() }));

import { auth } from "@/auth";
import { getSettings } from "@/lib/settings";
import { POST as adminSettingsPOST } from "@/app/api/admin/settings/route";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();

beforeEach(async () => {
  vi.clearAllMocks();
  await db.appSetting.deleteMany({ where: { key: "homeCurrency" } });
});

async function mkUser(tag: string, role: Role) {
  return db.user.create({ data: { email: `hc-${tag}-${Date.now()}-${Math.random()}@hc.test`, displayName: tag, role } });
}
function adminReq(body: unknown, origin: string | null = "http://localhost:3000") {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (origin) headers.Origin = origin;
  return new NextRequest("http://localhost:3000/api/admin/settings", { method: "POST", headers, body: JSON.stringify(body) });
}

describe("POST /api/admin/settings: homeCurrency", () => {
  it("an ADMIN can set homeCurrency to a valid ISO-4217 code, and it round-trips", async () => {
    const admin = await mkUser("admin-ok", Role.ADMIN);
    mockedAuth.mockResolvedValue({ user: { id: admin.id, role: Role.ADMIN } } as never);
    const res = await adminSettingsPOST(adminReq({ homeCurrency: "USD" }));
    expect(res.status).toBe(200);
    expect((await getSettings()).homeCurrency).toBe("USD");
  });

  it("rejects a malformed currency code (lowercase / wrong length)", async () => {
    const admin = await mkUser("admin-bad", Role.ADMIN);
    mockedAuth.mockResolvedValue({ user: { id: admin.id, role: Role.ADMIN } } as never);

    const lower = await adminSettingsPOST(adminReq({ homeCurrency: "cad" }));
    expect(lower.status).toBe(400);

    const tooLong = await adminSettingsPOST(adminReq({ homeCurrency: "CADX" }));
    expect(tooLong.status).toBe(400);

    // Nothing persisted from the rejected requests.
    expect((await getSettings()).homeCurrency).not.toBe("cad");
  });

  it("forbids a non-ADMIN actor (403), nothing changed", async () => {
    const employee = await mkUser("emp", Role.EMPLOYEE);
    mockedAuth.mockResolvedValue({ user: { id: employee.id, role: Role.EMPLOYEE } } as never);
    const res = await adminSettingsPOST(adminReq({ homeCurrency: "EUR" }));
    expect(res.status).toBe(403);
    expect((await getSettings()).homeCurrency).not.toBe("EUR");
  });

  it("rejects a bad origin (403) before writing", async () => {
    const admin = await mkUser("admin-origin", Role.ADMIN);
    mockedAuth.mockResolvedValue({ user: { id: admin.id, role: Role.ADMIN } } as never);
    const res = await adminSettingsPOST(adminReq({ homeCurrency: "GBP" }, "http://evil.example.com"));
    expect(res.status).toBe(403);
  });
});
