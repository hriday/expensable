import { describe, it, expect, vi } from "vitest";
import type { ExportRow } from "@/lib/export/rows";
import type { NetSuiteClient } from "@/lib/integrations/netsuite/client";
import {
  deriveExternalId,
  resolveAccounts,
  groupBySubsidiary,
  resolveVendorId,
  buildVendorBillInput,
  type NetSuiteLiveConfig,
} from "@/lib/integrations/netsuite/mapping";

function row(over: Partial<ExportRow> = {}): ExportRow {
  return {
    reportId: "r1", reportName: "Aug", reportTotalCad: 100, exportedAt: null, billNo: null,
    date: new Date("2026-08-28T00:00:00Z"), merchant: "Cafe", glCode: "500", category: "Meals",
    amount: 44.63, currency: "CAD", cadAmount: 44.63, taxCad: 2.13, reclaimableCad: 2.13,
    jurisdiction: "CA-ON", entityCode: "CA", department: "ENG", owner: "Jane Doe", reason: "Lunch", ...over,
  };
}
const cfg: NetSuiteLiveConfig = { payeeMode: "single", singleVendorId: "42", subsidiaryMap: { CA: "1", US: "2" } };

describe("deriveExternalId", () => {
  it("varies by subsidiary and generation, stable otherwise, 40 chars", () => {
    expect(deriveExternalId("r1", "1", 0)).toBe(deriveExternalId("r1", "1", 0));
    expect(deriveExternalId("r1", "1", 0)).not.toBe(deriveExternalId("r1", "2", 0));
    expect(deriveExternalId("r1", "1", 0)).not.toBe(deriveExternalId("r1", "1", 1));
    expect(deriveExternalId("r1", "1", 0)).toHaveLength(40);
  });
});

describe("groupBySubsidiary", () => {
  it("groups rows by entity→subsidiary", () => {
    const groups = groupBySubsidiary([row({ entityCode: "CA" }), row({ entityCode: "US" }), row({ entityCode: "CA" })], cfg);
    expect(groups.get("1")).toHaveLength(2);
    expect(groups.get("2")).toHaveLength(1);
  });
  it("throws fail-closed on an unmapped entity", () => {
    expect(() => groupBySubsidiary([row({ entityCode: "ZZ" })], cfg)).toThrow(/ZZ/);
  });
});

describe("resolveAccounts", () => {
  it("throws on an unmatched glCode", () => {
    expect(() => resolveAccounts([row({ glCode: "999" })], [{ code: "500" }])).toThrow(/999/);
  });
  it("applies overrides", () => {
    const c = { ...cfg, accountOverrides: { "500": "700" } };
    expect(resolveAccounts([row()], [{ code: "700" }], c.accountOverrides)).toContain("700");
  });
});

describe("resolveVendorId", () => {
  it("single mode returns configured id", async () => {
    const client = { findVendorId: vi.fn() } as unknown as NetSuiteClient;
    expect(await resolveVendorId(client, { ownerName: "Jane" }, cfg)).toBe("42");
    expect(client.findVendorId).not.toHaveBeenCalled();
  });
  it("per-employee fails closed when not found", async () => {
    const client = { findVendorId: vi.fn(async () => null) } as unknown as NetSuiteClient;
    await expect(resolveVendorId(client, { ownerName: "Nobody" }, { ...cfg, payeeMode: "per-employee" })).rejects.toThrow(/vendor/i);
  });
});

describe("buildVendorBillInput", () => {
  it("builds an expense-sublist vendor bill for one subsidiary", () => {
    const bill = buildVendorBillInput({
      report: { name: "Aug", date: new Date("2026-08-28T00:00:00Z") },
      rows: [row(), row({ glCode: "500", department: null })],
      vendorId: "42", subsidiaryId: "1",
      cfg: { ...cfg, departmentMap: { ENG: "10" } },
      currency: "EUR",
    }) as {
      entity: { id: string }; subsidiary: { id: string }; approvalStatus: string; currency: { refName: string };
      expense: { items: Array<{ account: { id: string }; amount: number; department?: { id: string } }> };
    };
    expect(bill.entity.id).toBe("42");
    expect(bill.subsidiary.id).toBe("1");
    expect(bill.currency.refName).toBe("EUR");
    expect(bill.approvalStatus).toBe("approved");
    expect(bill.expense.items).toHaveLength(2);
    expect(bill.expense.items[0].account.id).toBe("500");
    expect(bill.expense.items[0].amount).toBeCloseTo(44.63, 2);
    expect(bill.expense.items[0].department?.id).toBe("10");
    expect(bill.expense.items[1].department).toBeUndefined(); // unmapped department omitted
  });
});
