import { describe, it, expect } from "vitest";
import { PRESETS, defaultConfigFor, resolveGenericConfig, type GenericExportTargetId } from "@/lib/export/presets";
import { genericCsvAdapter, buildGenericCsv } from "@/lib/export/adapters/generic-csv";
import type { ExportRow } from "@/lib/export/rows";
import type { Settings } from "@/lib/settings";

// Task 7 (pluggable accounting exports): default GenericCsvConfig presets for the four
// generic-CSV targets, plus the read-side fallback (resolveGenericConfig) that Task 8's
// export-dispatch route will call. These tests cover: every preset validates, every preset
// renders a sensible header + representative data row for a small seeded ExportRow set, and
// defaultConfigFor/resolveGenericConfig return the right preset by id.

const TARGET_IDS: GenericExportTargetId[] = ["quickbooks", "xero", "netsuite", "custom-csv"];

function row(overrides: Partial<ExportRow> = {}): ExportRow {
  return {
    reportId: "r1",
    reportName: "Report One",
    reportTotalCad: 42,
    exportedAt: null,
    billNo: null,
    date: new Date("2031-06-01T00:00:00.000Z"),
    merchant: "Acme Co",
    glCode: "6000",
    category: "Travel",
    amount: 42,
    currency: "USD",
    cadAmount: 56.7,
    taxCad: 4.2,
    reclaimableCad: 4.2,
    jurisdiction: "ON",
    entityCode: "E1",
    department: "D1",
    owner: "Owner A",
    reason: "client dinner",
    ...overrides,
  };
}

describe("PRESETS", () => {
  it.each(TARGET_IDS)("%s: passes genericCsvAdapter.validateConfig", (id) => {
    expect(() => genericCsvAdapter.validateConfig(PRESETS[id])).not.toThrow();
  });
});

describe("PRESETS: rendered output", () => {
  it("quickbooks: Date, Vendor, Account, Amount, Currency, Memo (US date format)", () => {
    const csv = buildGenericCsv([row()], PRESETS.quickbooks);
    const [header, data] = csv.replace(/^﻿/, "").trim().split("\r\n");
    expect(header).toBe("Date,Vendor,Account,Amount,Currency,Memo");
    expect(data).toBe("06/01/2031,Acme Co,6000,42.00,USD,client dinner");
  });

  it("xero: InvoiceDate, ContactName, Description, UnitAmount, AccountCode, Currency", () => {
    const csv = buildGenericCsv([row()], PRESETS.xero);
    const [header, data] = csv.replace(/^﻿/, "").trim().split("\r\n");
    expect(header).toBe("InvoiceDate,ContactName,Description,UnitAmount,AccountCode,Currency");
    expect(data).toBe("2031-06-01,Acme Co,client dinner,42.00,6000,USD");
  });

  it("netsuite: Date, Name, Account, Amount, Department, Memo, Currency", () => {
    const csv = buildGenericCsv([row()], PRESETS.netsuite);
    const [header, data] = csv.replace(/^﻿/, "").trim().split("\r\n");
    expect(header).toBe("Date,Name,Account,Amount,Department,Memo,Currency");
    expect(data).toBe("2031-06-01,Acme Co,6000,42.00,D1,client dinner,USD");
  });

  it("custom-csv: Date, Merchant, GL Code, Amount (CAD)", () => {
    const csv = buildGenericCsv([row()], PRESETS["custom-csv"]);
    const [header, data] = csv.replace(/^﻿/, "").trim().split("\r\n");
    expect(header).toBe("Date,Merchant,GL Code,Amount (CAD)");
    expect(data).toBe("2031-06-01,Acme Co,6000,56.70");
  });
});

describe("defaultConfigFor", () => {
  it.each(TARGET_IDS)("returns PRESETS.%s for that id", (id) => {
    expect(defaultConfigFor(id)).toBe(PRESETS[id]);
  });

  it("throws for sage-intacct rather than inventing a generic preset", () => {
    expect(() => defaultConfigFor("sage-intacct")).toThrow(/not a generic-CSV target/);
  });
});

describe("resolveGenericConfig", () => {
  function settingsWith(exportConfig: string | null): Settings {
    return {
      qcRegistered: null,
      brandPrimary: null,
      brandPrimaryForeground: null,
      brandAccent: null,
      brandSurface: null,
      autoApproveThresholdCad: null,
      escalationDays: null,
      dualApproveThresholdCad: null,
      homeCurrency: null,
      activeExportTarget: null,
      exportConfig,
    };
  }

  it("falls back to the preset when exportConfig is absent", () => {
    expect(resolveGenericConfig(settingsWith(null), "quickbooks")).toEqual(PRESETS.quickbooks);
  });

  it("falls back to the preset when the target's slice is an empty object", () => {
    expect(resolveGenericConfig(settingsWith(JSON.stringify({ quickbooks: {} })), "quickbooks")).toEqual(
      PRESETS.quickbooks
    );
  });

  it("falls back to the preset when the saved slice fails validateConfig", () => {
    const saved = JSON.stringify({ xero: { columns: [] } });
    expect(resolveGenericConfig(settingsWith(saved), "xero")).toEqual(PRESETS.xero);
  });

  it("uses finance's saved config when present and valid", () => {
    const custom = {
      columns: [{ field: "merchant", header: "Who" }],
      grouping: "per-receipt",
      dateFormat: "iso",
      decimalPlaces: 2,
      delimiter: ",",
      includeHeader: true,
      filenameTemplate: "custom-{YYYYMMDD}.csv",
    };
    const saved = JSON.stringify({ netsuite: custom });
    expect(resolveGenericConfig(settingsWith(saved), "netsuite")).toEqual(custom);
  });
});
