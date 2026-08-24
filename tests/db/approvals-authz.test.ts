import { describe, it, expect, afterAll, vi } from "vitest";
import { NextRequest } from "next/server";
import { PrismaClient, Role } from "@prisma/client";

// Plan 23 batch 5 — H2 (thresholds can no longer be set via /api/finance/rules) and L1
// (AUDITOR can't reach GET /api/approvals). Same module-boundary mock convention as
// tests/db/finance-api.test.ts / tests/db/sage.test.ts.
vi.mock("@/auth", () => ({
  auth: vi.fn(),
  signIn: vi.fn(),
  signOut: vi.fn(),
}));

import { auth } from "@/auth";
import { GET as approvalsGET } from "@/app/api/approvals/route";
import { POST as financeRulesPOST } from "@/app/api/finance/rules/route";
import { setSetting, MAX_AUTO_APPROVE_CAD } from "@/lib/settings";

const mockedAuth = vi.mocked(auth);
const db = new PrismaClient();
afterAll(() => db.$disconnect());

function session(role: Role) {
  return { user: { id: `actor-${role}-${Math.random()}`, role } };
}

async function mkUser(tag: string, role: Role = Role.ADMIN) {
  return db.user.create({
    data: { email: `aa-${tag}-${Date.now()}-${Math.random()}@aa.test`, displayName: tag, role },
  });
}

function financeRulesReq(body: unknown) {
  return new NextRequest("http://localhost:3000/api/finance/rules", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
    body: JSON.stringify(body),
  });
}

describe("GET /api/approvals — L1 AUDITOR gate", () => {
  it("403s an AUDITOR", async () => {
    mockedAuth.mockResolvedValue(session(Role.AUDITOR) as never);
    const res = await approvalsGET();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "forbidden" });
  });

  it("200s an EMPLOYEE (unaffected)", async () => {
    mockedAuth.mockResolvedValue(session(Role.EMPLOYEE) as never);
    const res = await approvalsGET();
    expect(res.status).toBe(200);
  });
});

describe("POST /api/finance/rules — H2: approval thresholds are no longer FINANCE-settable", () => {
  it("rejects autoApproveThresholdCad as an unrecognized key (400)", async () => {
    const finance = await mkUser("fr1", Role.FINANCE);
    mockedAuth.mockResolvedValue({ user: { id: finance.id, role: Role.FINANCE } } as never);
    const res = await financeRulesPOST(financeRulesReq({ autoApproveThresholdCad: "999999" }));
    expect(res.status).toBe(400);

    // Confirm the malicious value was never actually written (some other db test file may
    // have left this global AppSetting key at its "" OFF sentinel — that's fine, only the
    // attempted "999999" value must never have landed).
    const row = await db.appSetting.findUnique({ where: { key: "autoApproveThresholdCad" } });
    expect(row?.value ?? "").not.toBe("999999");
  });

  it("rejects escalationDays and dualApproveThresholdCad as unrecognized keys (400)", async () => {
    const finance = await mkUser("fr2", Role.FINANCE);
    mockedAuth.mockResolvedValue({ user: { id: finance.id, role: Role.FINANCE } } as never);
    expect((await financeRulesPOST(financeRulesReq({ escalationDays: "1" }))).status).toBe(400);
    expect((await financeRulesPOST(financeRulesReq({ dualApproveThresholdCad: "1" }))).status).toBe(400);
  });

  it("still accepts the Sage-format keys for FINANCE", async () => {
    const finance = await mkUser("fr3", Role.FINANCE);
    mockedAuth.mockResolvedValue({ user: { id: finance.id, role: Role.FINANCE } } as never);
    // Spec E Task 10: the route now takes a per-target { targetId, config } object, adapter-validated.
    const res = await financeRulesPOST(
      financeRulesReq({ targetId: "sage-intacct", config: { taxDetailTaxable: "GST Taxable Purchase" } })
    );
    expect(res.status).toBe(200);
    // Spec E Task 3: this now folds into exportConfig["sage-intacct"], not its own row.
    await db.appSetting.deleteMany({ where: { key: { in: ["exportConfig", "activeExportTarget"] } } });
  });
});

describe("setSetting — H2: hard ceiling on autoApproveThresholdCad", () => {
  it("rejects a value above the ceiling and accepts one at/under it", async () => {
    const admin = await mkUser("ceil1", Role.ADMIN);
    await expect(setSetting(admin.id, "autoApproveThresholdCad", String(MAX_AUTO_APPROVE_CAD + 0.01))).rejects.toThrow(
      /ceiling|exceed/
    );
    const ok = await setSetting(admin.id, "autoApproveThresholdCad", String(MAX_AUTO_APPROVE_CAD));
    expect(ok.value).toBe(String(MAX_AUTO_APPROVE_CAD));
    await setSetting(admin.id, "autoApproveThresholdCad", "");
  });
});
