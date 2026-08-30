import { describe, it, expect, vi } from "vitest";
import type { ExportRow } from "@/lib/export/rows";
import type { SageClient } from "@/lib/integrations/sage/client";
import {
  deriveExternalId,
  resolveVendorId,
  buildBillLines,
  buildBillInput,
  type SageLiveConfig,
} from "@/lib/integrations/sage/mapping";

function row(over: Partial<ExportRow> = {}): ExportRow {
  return {
    reportId: "r1", reportName: "Aug", reportTotalCad: 100, exportedAt: null, billNo: null,
    date: new Date("2026-08-27T00:00:00Z"), merchant: "Cafe", glCode: "6000", category: "Meals",
    amount: 44.63, currency: "CAD", cadAmount: 44.63, taxCad: 2.13, reclaimableCad: 2.13,
    jurisdiction: "CA-ON", entityCode: "CAD-ENT", department: "ENG", owner: "Jane Doe",
    reason: "Team lunch", ...over,
  };
}

const noTax = { taxable: "GST Purchase", exempt: "GST Exempt Purchase" };

describe("deriveExternalId", () => {
  it("is stable for the same (reportId, generation) and changes with generation", () => {
    expect(deriveExternalId("r1", 0)).toBe(deriveExternalId("r1", 0));
    expect(deriveExternalId("r1", 0)).not.toBe(deriveExternalId("r1", 1));
    expect(deriveExternalId("r1", 0)).toHaveLength(32);
  });
});

describe("buildBillLines", () => {
  it("nets tax out of the amount and selects the taxable detail when taxed", () => {
    const [line] = buildBillLines([row()], { payeeMode: "single", singleVendorId: "V" }, noTax);
    expect(line.amount).toBeCloseTo(42.5, 2); // 44.63 - 2.13
    expect(line.taxAmount).toBeCloseTo(2.13, 2);
    expect(line.taxDetailId).toBe("GST Purchase");
    expect(line.locationId).toBe("CAD-ENT");
    expect(line.departmentId).toBe("ENG");
    expect(line.glAccountNo).toBe("6000");
  });

  it("selects the exempt detail when the line has no tax", () => {
    const [line] = buildBillLines([row({ taxCad: 0 })], { payeeMode: "single", singleVendorId: "V" }, noTax);
    expect(line.taxAmount).toBe(0);
    expect(line.taxDetailId).toBe("GST Exempt Purchase");
  });

  it("applies an accountOverride", () => {
    const cfg: SageLiveConfig = { payeeMode: "single", singleVendorId: "V", accountOverrides: { "6000": "7100" } };
    const [line] = buildBillLines([row()], cfg, noTax);
    expect(line.glAccountNo).toBe("7100");
  });

  it("throws on a null glCode (fail closed)", () => {
    expect(() => buildBillLines([row({ glCode: null })], { payeeMode: "single", singleVendorId: "V" }, noTax)).toThrow(/glCode/);
  });

  it("throws when a taxed line needs the taxable detail but it is unset", () => {
    expect(() => buildBillLines([row()], { payeeMode: "single", singleVendorId: "V" }, { taxable: null, exempt: "GST Exempt Purchase" })).toThrow(/taxable/i);
  });
});

describe("resolveVendorId", () => {
  it("single mode returns the configured vendor id", async () => {
    const client = { findVendorId: vi.fn() } as unknown as SageClient;
    const id = await resolveVendorId(client, { ownerName: "Jane Doe" }, { payeeMode: "single", singleVendorId: "CLEARING" });
    expect(id).toBe("CLEARING");
    expect(client.findVendorId).not.toHaveBeenCalled();
  });

  it("single mode throws when singleVendorId is unset", async () => {
    const client = { findVendorId: vi.fn() } as unknown as SageClient;
    await expect(resolveVendorId(client, { ownerName: "Jane Doe" }, { payeeMode: "single" })).rejects.toThrow(/singleVendorId/);
  });

  it("per-employee mode resolves by owner name and fails closed when missing", async () => {
    const found = { findVendorId: vi.fn(async () => "Jane Doe") } as unknown as SageClient;
    expect(await resolveVendorId(found, { ownerName: "Jane Doe" }, { payeeMode: "per-employee" })).toBe("Jane Doe");

    const missing = { findVendorId: vi.fn(async () => null) } as unknown as SageClient;
    await expect(resolveVendorId(missing, { ownerName: "Nobody" }, { payeeMode: "per-employee" })).rejects.toThrow(/vendor/i);
  });
});

describe("buildBillInput", () => {
  it("assembles the full bill input", () => {
    const input = buildBillInput({
      report: { name: "Aug", date: new Date("2026-08-27T00:00:00Z") },
      rows: [row()],
      vendorId: "Jane Doe",
      billNo: "20260827-000-EXP",
      externalId: "abc",
      action: "Submit",
      cfg: { payeeMode: "per-employee" },
      taxDetail: noTax,
      currency: "EUR",
    });
    expect(input.vendorId).toBe("Jane Doe");
    expect(input.billNo).toBe("20260827-000-EXP");
    expect(input.currency).toBe("EUR");
    expect(input.action).toBe("Submit");
    expect(input.description).toBe("Aug");
    expect(input.lines).toHaveLength(1);
  });
});
