import { describe, it, expect } from "vitest";
import { db } from "@/lib/db";

// Proves the composite-unique model: a single-bill provider writes one row with subGroup "";
// a multi-bill provider writes several rows for the same (reportId, provider) distinguished by
// subGroup, without violating the unique.
async function makeReport() {
  const u = await db.user.create({
    data: { email: `ref-${Math.random().toString(36).slice(2)}@t.test`, displayName: "R", role: "EMPLOYEE" },
  });
  return db.expenseReport.create({ data: { name: "R", status: "APPROVED", ownerId: u.id } });
}

describe("AccountingExportRef.subGroup", () => {
  it("allows one row per (report, provider) with subGroup '' (single-bill providers)", async () => {
    const r = await makeReport();
    await db.accountingExportRef.create({
      data: { reportId: r.id, provider: "xero", realmId: "t", externalId: "e1", externalType: "ACCPAY", syncToken: "", status: "posted", subGroup: "" },
    });
    const found = await db.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: r.id, provider: "xero", subGroup: "" } },
    });
    expect(found?.externalId).toBe("e1");
  });

  it("allows multiple rows per (report, provider) distinguished by subGroup (NetSuite)", async () => {
    const r = await makeReport();
    await db.accountingExportRef.create({
      data: { reportId: r.id, provider: "netsuite", realmId: "acct", externalId: "b-sub1", externalType: "VENDORBILL", syncToken: "", status: "posted", subGroup: "SUB1" },
    });
    await db.accountingExportRef.create({
      data: { reportId: r.id, provider: "netsuite", realmId: "acct", externalId: "b-sub2", externalType: "VENDORBILL", syncToken: "", status: "posted", subGroup: "SUB2" },
    });
    const rows = await db.accountingExportRef.findMany({ where: { reportId: r.id, provider: "netsuite" } });
    expect(rows.map((x) => x.subGroup).sort()).toEqual(["SUB1", "SUB2"]);
  });

  it("defaults subGroup to '' when omitted on create", async () => {
    const r = await makeReport();
    await db.accountingExportRef.create({
      data: { reportId: r.id, provider: "quickbooks", realmId: "t", externalId: "q1", externalType: "Bill", syncToken: "", status: "posted" },
    });
    const found = await db.accountingExportRef.findUnique({
      where: { reportId_provider_subGroup: { reportId: r.id, provider: "quickbooks", subGroup: "" } },
    });
    expect(found?.subGroup).toBe("");
  });
});
