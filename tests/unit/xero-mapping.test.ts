import { describe, it, expect, vi } from "vitest";
import {
  resolveAccounts,
  resolveContactId,
  buildInvoiceInput,
  deriveIdempotencyKey,
  type XeroLiveConfig,
} from "@/lib/integrations/xero/mapping";
import type { ExportRow } from "@/lib/export/rows";
import type { XeroClient } from "@/lib/integrations/xero/client";

function row(overrides: Partial<ExportRow> = {}): ExportRow {
  return {
    reportId: "report-1",
    reportName: "August Expenses",
    reportTotalCad: 150,
    exportedAt: null,
    billNo: null,
    date: new Date("2026-08-10T00:00:00.000Z"),
    merchant: "Acme Co",
    glCode: "429",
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

const accounts = [
  { code: "429", name: "Meals and Entertainment" },
  { code: "310", name: "Office Supplies" },
];

describe("resolveAccounts", () => {
  it("returns the set of valid codes actually used when every distinct glCode matches", () => {
    const rows = [row({ glCode: "429" }), row({ glCode: "429" }), row({ glCode: "310" })];
    const result = resolveAccounts(rows, accounts);
    expect(result).toEqual(new Set(["429", "310"]));
  });

  it("throws listing an unknown glCode", () => {
    const rows = [row({ glCode: "429" }), row({ glCode: "9999" })];
    expect(() => resolveAccounts(rows, accounts)).toThrow(/9999/);
  });

  it("throws listing a null glCode", () => {
    const rows = [row({ glCode: null })];
    expect(() => resolveAccounts(rows, accounts)).toThrow(/null/);
  });

  it("throws listing every unmatched code and null together", () => {
    const rows = [row({ glCode: "9999" }), row({ glCode: null }), row({ glCode: "8888" })];
    expect(() => resolveAccounts(rows, accounts)).toThrow(/9999/);
    expect(() => resolveAccounts(rows, accounts)).toThrow(/8888/);
    expect(() => resolveAccounts(rows, accounts)).toThrow(/null/);
  });

  it("applies overrides before validating membership", () => {
    const rows = [row({ glCode: "OLD-CODE" })];
    const result = resolveAccounts(rows, accounts, { "OLD-CODE": "429" });
    expect(result).toEqual(new Set(["429"]));
  });

  it("still throws when an override target isn't a known account code", () => {
    const rows = [row({ glCode: "OLD-CODE" })];
    expect(() => resolveAccounts(rows, accounts, { "OLD-CODE": "NOT-REAL" })).toThrow(/OLD-CODE/);
  });
});

describe("deriveIdempotencyKey", () => {
  it("is stable for the same reportId + generation", () => {
    expect(deriveIdempotencyKey("report-1", 0)).toBe(deriveIdempotencyKey("report-1", 0));
  });

  it("differs across ids", () => {
    expect(deriveIdempotencyKey("report-1", 0)).not.toBe(deriveIdempotencyKey("report-2", 0));
  });

  it("differs across generations for the same id", () => {
    expect(deriveIdempotencyKey("report-1", 0)).not.toBe(deriveIdempotencyKey("report-1", 1));
  });

  it("is 32 hex chars", () => {
    expect(deriveIdempotencyKey("report-1", 0)).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("buildInvoiceInput", () => {
  const baseCfg: XeroLiveConfig = { payeeMode: "single", singleContactId: "contact-1" };

  it("emits one LineItem per receipt with the invoice-level fields set", () => {
    const receipts = [
      row({ merchant: "Acme Co", cadAmount: 100, glCode: "429", reason: "Client dinner" }),
      row({ merchant: "West Diner", cadAmount: 45.5, glCode: "429", reason: "Team lunch" }),
    ];

    const invoice = buildInvoiceInput({
      report: { name: "August Expenses", date: new Date("2026-08-15T00:00:00.000Z") },
      receipts,
      contactId: "contact-1",
      currency: "CAD",
      cfg: baseCfg,
    }) as Record<string, unknown>;

    expect(invoice.Type).toBe("ACCPAY");
    expect(invoice.Contact).toEqual({ ContactID: "contact-1" });
    expect(invoice.Date).toBe("2026-08-15");
    expect(invoice.CurrencyCode).toBe("CAD");
    expect(invoice.Reference).toBe("August Expenses");
    expect(invoice.Status).toBe("AUTHORISED");

    const lines = invoice.LineItems as Array<Record<string, unknown>>;
    expect(lines).toHaveLength(2);
    expect(lines[0].Description).toBe("Acme Co — Client dinner");
    expect(lines[0].Quantity).toBe(1);
    expect(lines[0].UnitAmount).toBe(100);
    expect(lines[0].AccountCode).toBe("429");
    expect(lines[0].TaxType).toBe("NONE");
    expect(lines[1].UnitAmount).toBe(45.5);
  });

  it("uses the passed currency as CurrencyCode", () => {
    const invoice = buildInvoiceInput({
      report: { name: "r", date: new Date("2026-01-01") },
      receipts: [row({ glCode: "429" })],
      contactId: "contact-1",
      cfg: baseCfg,
      currency: "EUR",
    }) as Record<string, unknown>;
    expect(invoice.CurrencyCode).toBe("EUR");
  });

  it("applies account overrides to AccountCode", () => {
    const receipts = [row({ glCode: "429" })];
    const invoice = buildInvoiceInput({
      report: { name: "August Expenses", date: new Date("2026-08-15") },
      receipts,
      contactId: "contact-1",
      currency: "CAD",
      cfg: { ...baseCfg, accountOverrides: { "429": "999" } },
    }) as Record<string, unknown>;
    const lines = invoice.LineItems as Array<Record<string, unknown>>;
    expect(lines[0].AccountCode).toBe("999");
  });

  it("trims nulls from Description when merchant or reason is missing", () => {
    const receipts = [row({ merchant: null, reason: null, glCode: "429" })];
    const invoice = buildInvoiceInput({
      report: { name: "August Expenses", date: new Date("2026-08-15") },
      receipts,
      contactId: "contact-1",
      currency: "CAD",
      cfg: baseCfg,
    }) as Record<string, unknown>;
    const lines = invoice.LineItems as Array<Record<string, unknown>>;
    expect(lines[0].Description).not.toMatch(/null/);
  });

  it("applies the configured default TaxType", () => {
    const receipts = [row({ glCode: "429" })];
    const invoice = buildInvoiceInput({
      report: { name: "August Expenses", date: new Date("2026-08-15") },
      receipts,
      contactId: "contact-1",
      currency: "CAD",
      cfg: { ...baseCfg, defaultTaxType: "INPUT2" },
    }) as Record<string, unknown>;
    const lines = invoice.LineItems as Array<Record<string, unknown>>;
    expect(lines[0].TaxType).toBe("INPUT2");
  });

  it("defaults TaxType to NONE when not configured", () => {
    const receipts = [row({ glCode: "429" })];
    const invoice = buildInvoiceInput({
      report: { name: "August Expenses", date: new Date("2026-08-15") },
      receipts,
      contactId: "contact-1",
      currency: "CAD",
      cfg: baseCfg,
    }) as Record<string, unknown>;
    const lines = invoice.LineItems as Array<Record<string, unknown>>;
    expect(lines[0].TaxType).toBe("NONE");
  });
});

describe("resolveContactId", () => {
  function stubClient(overrides: Partial<XeroClient> = {}): XeroClient {
    return {
      getConnections: vi.fn(async () => []),
      queryAccounts: vi.fn(async () => []),
      findContact: vi.fn(async () => null),
      createContact: vi.fn(async () => ({ contactId: "new-1" })),
      createInvoice: vi.fn(async () => ({ invoiceId: "inv-1" })),
      voidInvoice: vi.fn(async () => {}),
      refreshIfNeeded: vi.fn(async () => {}),
      ...overrides,
    };
  }

  it("single mode returns cfg.singleContactId", async () => {
    const client = stubClient();
    const cfg: XeroLiveConfig = { payeeMode: "single", singleContactId: "contact-1" };
    const id = await resolveContactId(client, { ownerName: "Jordan Rivera" }, cfg);
    expect(id).toBe("contact-1");
    expect(client.findContact).not.toHaveBeenCalled();
  });

  it("single mode throws when singleContactId is unset", async () => {
    const client = stubClient();
    const cfg: XeroLiveConfig = { payeeMode: "single" };
    await expect(resolveContactId(client, { ownerName: "Jordan Rivera" }, cfg)).rejects.toThrow();
  });

  it("per-employee mode returns the found contact's id without creating", async () => {
    const client = stubClient({ findContact: vi.fn(async () => ({ contactId: "found-1" })) });
    const cfg: XeroLiveConfig = { payeeMode: "per-employee" };
    const id = await resolveContactId(
      client,
      { ownerName: "Jordan Rivera", ownerEmail: "jordan@example.com" },
      cfg,
    );
    expect(id).toBe("found-1");
    expect(client.findContact).toHaveBeenCalledWith("jordan@example.com");
    expect(client.createContact).not.toHaveBeenCalled();
  });

  it("per-employee mode creates a contact when none is found, then returns its id", async () => {
    const client = stubClient({
      findContact: vi.fn(async () => null),
      createContact: vi.fn(async () => ({ contactId: "new-1" })),
    });
    const cfg: XeroLiveConfig = { payeeMode: "per-employee" };
    const id = await resolveContactId(
      client,
      { ownerName: "Jordan Rivera", ownerEmail: "jordan@example.com" },
      cfg,
    );
    expect(id).toBe("new-1");
    expect(client.createContact).toHaveBeenCalledWith("Jordan Rivera", "jordan@example.com");
  });

  it("per-employee mode falls back to owner name lookup when no email is present", async () => {
    const client = stubClient();
    const cfg: XeroLiveConfig = { payeeMode: "per-employee" };
    await resolveContactId(client, { ownerName: "Jordan Rivera" }, cfg);
    expect(client.findContact).toHaveBeenCalledWith("Jordan Rivera");
  });
});
