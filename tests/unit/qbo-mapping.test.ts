import { describe, it, expect, vi } from "vitest";
import {
  resolveAccounts,
  resolveVendorId,
  buildBillInput,
  deriveRequestId,
  type QboLiveConfig,
} from "@/lib/integrations/quickbooks/mapping";
import type { ExportRow } from "@/lib/export/rows";
import type { QboAccount, QboClient, QboVendor } from "@/lib/integrations/quickbooks/client";

function row(overrides: Partial<ExportRow> = {}): ExportRow {
  return {
    reportId: "report-1",
    reportName: "August Expenses",
    reportTotalCad: 150,
    exportedAt: null,
    billNo: null,
    date: new Date("2026-08-10T00:00:00.000Z"),
    merchant: "Acme Co",
    glCode: "6000",
    category: "Meals",
    amount: 100,
    currency: "CAD",
    cadAmount: 100,
    taxCad: 13,
    reclaimableCad: 13,
    jurisdiction: "ON",
    entityCode: "DEFAULT",
    department: null,
    owner: "Jordan Rivera",
    reason: "Client dinner",
    ...overrides,
  };
}

const accounts: QboAccount[] = [
  { id: "1", acctNum: "6000", name: "Meals and Entertainment" },
  { id: "2", name: "West Diner Expenses" },
];

describe("resolveAccounts", () => {
  it("matches by acctNum first", () => {
    const map = resolveAccounts([row({ glCode: "6000" })], accounts);
    expect(map.get("6000")).toBe("1");
  });

  it("matches by name when acctNum doesn't match", () => {
    const map = resolveAccounts(
      [row({ glCode: "West Diner Expenses" })],
      accounts,
    );
    expect(map.get("West Diner Expenses")).toBe("2");
  });

  it("overrides win over auto-match", () => {
    const map = resolveAccounts([row({ glCode: "6000" })], accounts, { "6000": "999" });
    expect(map.get("6000")).toBe("999");
  });

  it("throws listing every unmatched glCode", () => {
    const rows = [row({ glCode: "6000" }), row({ glCode: "9999" }), row({ glCode: "8888" })];
    expect(() => resolveAccounts(rows, accounts)).toThrow(/9999/);
    expect(() => resolveAccounts(rows, accounts)).toThrow(/8888/);
  });

  it("treats a null glCode as an unmatched/error entry", () => {
    const rows = [row({ glCode: null })];
    expect(() => resolveAccounts(rows, accounts)).toThrow();
  });

  it("does not throw when every distinct glCode matches", () => {
    const rows = [row({ glCode: "6000" }), row({ glCode: "6000" }), row({ glCode: "West Diner Expenses" })];
    expect(() => resolveAccounts(rows, accounts)).not.toThrow();
  });
});

describe("deriveRequestId", () => {
  it("is stable for the same reportId + generation", () => {
    expect(deriveRequestId("report-1", 0)).toBe(deriveRequestId("report-1", 0));
  });

  it("differs across ids", () => {
    expect(deriveRequestId("report-1", 0)).not.toBe(deriveRequestId("report-2", 0));
  });

  it("differs across generations for the same id (so a re-post after a void gets a fresh Bill)", () => {
    expect(deriveRequestId("report-1", 0)).not.toBe(deriveRequestId("report-1", 1));
  });

  it("is 32 hex chars", () => {
    expect(deriveRequestId("report-1", 0)).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("buildBillInput", () => {
  const accountMap = new Map([["6000", "1"]]);
  const baseCfg: QboLiveConfig = { payeeMode: "single", singleVendorId: "42" };

  it("emits one line per receipt with Amount === cadAmount and correct AccountRef", () => {
    const receipts = [
      row({ merchant: "Acme Co", cadAmount: 100, glCode: "6000", reason: "Client dinner" }),
      row({ merchant: "West Diner", cadAmount: 45.5, glCode: "6000", reason: "Team lunch" }),
    ];

    const bill = buildBillInput({
      report: { id: "report-1", name: "August Expenses", date: new Date("2026-08-15T00:00:00.000Z") },
      receipts,
      vendorId: "37",
      accountMap,
      currency: "CAD",
      cfg: baseCfg,
    }) as Record<string, unknown>;

    expect(bill.VendorRef).toEqual({ value: "37" });
    expect(bill.CurrencyRef).toEqual({ value: "CAD" });
    expect(bill.GlobalTaxCalculation).toBe("TaxExcluded");
    expect(bill.PrivateNote).toBe("August Expenses");

    const lines = bill.Line as Array<Record<string, unknown>>;
    expect(lines).toHaveLength(2);
    expect(lines[0].Amount).toBe(100);
    expect(lines[0].DetailType).toBe("AccountBasedExpenseLineDetail");
    expect(lines[0].Description).toBe("Acme Co — Client dinner");
    expect((lines[0].AccountBasedExpenseLineDetail as Record<string, unknown>).AccountRef).toEqual({ value: "1" });
    expect((lines[0].AccountBasedExpenseLineDetail as Record<string, unknown>).BillableStatus).toBe("NotBillable");

    expect(lines[1].Amount).toBe(45.5);
  });

  it("uses the passed currency as CurrencyRef", () => {
    const bill = buildBillInput({
      report: { id: "report-1", name: "r", date: new Date("2026-01-01") },
      receipts: [row({ glCode: "6000" })],
      vendorId: "37",
      accountMap,
      cfg: baseCfg,
      currency: "EUR",
    }) as Record<string, unknown>;
    expect(bill.CurrencyRef).toEqual({ value: "EUR" });
  });

  it("trims nulls from Description when merchant or reason is missing", () => {
    const receipts = [row({ merchant: null, reason: null, glCode: "6000" })];
    const bill = buildBillInput({
      report: { id: "report-1", name: "August Expenses", date: new Date("2026-08-15") },
      receipts,
      vendorId: "37",
      accountMap,
      currency: "CAD",
      cfg: baseCfg,
    }) as Record<string, unknown>;
    const lines = bill.Line as Array<Record<string, unknown>>;
    expect(lines[0].Description).not.toMatch(/null/);
  });

  it("applies default tax code when configured", () => {
    const receipts = [row({ glCode: "6000" })];
    const bill = buildBillInput({
      report: { id: "report-1", name: "August Expenses", date: new Date("2026-08-15") },
      receipts,
      vendorId: "37",
      accountMap,
      currency: "CAD",
      cfg: { ...baseCfg, defaultTaxCodeId: "TAX1" },
    }) as Record<string, unknown>;
    const lines = bill.Line as Array<Record<string, unknown>>;
    expect((lines[0].AccountBasedExpenseLineDetail as Record<string, unknown>).TaxCodeRef).toEqual({ value: "TAX1" });
  });

  it("omits TaxCodeRef when no default tax code is configured", () => {
    const receipts = [row({ glCode: "6000" })];
    const bill = buildBillInput({
      report: { id: "report-1", name: "August Expenses", date: new Date("2026-08-15") },
      receipts,
      vendorId: "37",
      accountMap,
      currency: "CAD",
      cfg: baseCfg,
    }) as Record<string, unknown>;
    const lines = bill.Line as Array<Record<string, unknown>>;
    expect((lines[0].AccountBasedExpenseLineDetail as Record<string, unknown>).TaxCodeRef).toBeUndefined();
  });

  it("includes APAccountRef when cfg.apAccountId is set, omits it otherwise", () => {
    const receipts = [row({ glCode: "6000" })];
    const args = {
      report: { id: "report-1", name: "August Expenses", date: new Date("2026-08-15") },
      receipts,
      vendorId: "37",
      accountMap,
      currency: "CAD",
    };

    const withAp = buildBillInput({ ...args, cfg: { ...baseCfg, apAccountId: "77" } }) as Record<string, unknown>;
    expect(withAp.APAccountRef).toEqual({ value: "77" });

    const withoutAp = buildBillInput({ ...args, cfg: baseCfg }) as Record<string, unknown>;
    expect(withoutAp.APAccountRef).toBeUndefined();
  });
});

describe("resolveVendorId", () => {
  function stubClient(overrides: Partial<QboClient> = {}): QboClient {
    return {
      queryAccounts: vi.fn(async () => []),
      findVendor: vi.fn(async () => null),
      createVendor: vi.fn(async () => ({ id: "new-1", displayName: "New Vendor" }) as QboVendor),
      createBill: vi.fn(async () => ({ id: "1", syncToken: "0" })),
      deleteBill: vi.fn(async () => {}),
      ...overrides,
    };
  }

  it("single mode returns cfg.singleVendorId", async () => {
    const client = stubClient();
    const cfg: QboLiveConfig = { payeeMode: "single", singleVendorId: "42" };
    const id = await resolveVendorId(client, { ownerName: "Jordan Rivera" }, cfg);
    expect(id).toBe("42");
    expect(client.findVendor).not.toHaveBeenCalled();
  });

  it("single mode throws when singleVendorId is unset", async () => {
    const client = stubClient();
    const cfg: QboLiveConfig = { payeeMode: "single" };
    await expect(resolveVendorId(client, { ownerName: "Jordan Rivera" }, cfg)).rejects.toThrow();
  });

  it("per-employee mode returns the found vendor's id without creating", async () => {
    const found: QboVendor = { id: "37", displayName: "Jordan Rivera" };
    const client = stubClient({ findVendor: vi.fn(async () => found) });
    const cfg: QboLiveConfig = { payeeMode: "per-employee" };
    const id = await resolveVendorId(client, { ownerName: "Jordan Rivera", ownerEmail: "jordan@example.com" }, cfg);
    expect(id).toBe("37");
    expect(client.createVendor).not.toHaveBeenCalled();
  });

  it("per-employee mode creates a vendor when none is found, then returns its id", async () => {
    const client = stubClient({
      findVendor: vi.fn(async () => null),
      createVendor: vi.fn(async () => ({ id: "new-1", displayName: "Jordan Rivera" }) as QboVendor),
    });
    const cfg: QboLiveConfig = { payeeMode: "per-employee" };
    const id = await resolveVendorId(client, { ownerName: "Jordan Rivera", ownerEmail: "jordan@example.com" }, cfg);
    expect(id).toBe("new-1");
    expect(client.createVendor).toHaveBeenCalledWith("Jordan Rivera", "jordan@example.com");
  });
});
