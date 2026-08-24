import { describe, it, expect } from "vitest";
import {
  buildGenericCsv,
  renderFilename,
  genericCsvAdapter,
  FIELD_CATALOG,
  type GenericCsvConfig,
} from "@/lib/export/adapters/generic-csv";
import type { ExportRow } from "@/lib/export/rows";
import { resolveAdapter } from "@/lib/export/registry";

// Task 6 (pluggable accounting exports): GenericCsvAdapter is a single config-driven CSV
// mapper reused by every non-Sage target (quickbooks/xero/netsuite/custom-csv) — these tests
// cover buildGenericCsv (the pure builder: rows + config in, CSV string out) directly, plus
// the adapter's static shape/validateConfig/registration. build()'s db-backed behavior
// (loadExportRows + exportedAt stamping) is covered by tests/db/generic-csv-adapter.test.ts.

function row(overrides: Partial<ExportRow> = {}): ExportRow {
  return {
    reportId: "r1",
    reportName: "Report One",
    reportTotalCad: 30,
    exportedAt: null,
    billNo: null,
    date: new Date("2031-06-01T00:00:00.000Z"),
    merchant: "Acme Co",
    glCode: "6000",
    category: "Travel",
    amount: 10,
    currency: "CAD",
    cadAmount: 10,
    taxCad: 1,
    reclaimableCad: 1,
    jurisdiction: "ON",
    entityCode: "E1",
    department: "D1",
    owner: "Owner A",
    reason: "client dinner",
    ...overrides,
  };
}

// buildGenericCsv always CRLF-terminates every line (including the last), so a plain
// `.split("\r\n")` leaves a trailing "" element - drop it. Deliberately NOT `.trim()`, which
// would also (incorrectly) swallow a legitimately EMPTY last content line, e.g. a single row
// whose only column value is "". Also strips the leading UTF-8 BOM (see the dedicated "BOM"
// describe block below for a test that asserts the BOM is actually there) so every other
// test's line-content assertions don't have to know about it.
function splitLines(csv: string): string[] {
  const withoutBom = csv.startsWith("﻿") ? csv.slice(1) : csv;
  const parts = withoutBom.split("\r\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return parts;
}

function baseConfig(overrides: Partial<GenericCsvConfig> = {}): GenericCsvConfig {
  return {
    columns: [
      { field: "merchant", header: "Vendor" },
      { field: "amount", header: "Amount" },
    ],
    grouping: "per-receipt",
    dateFormat: "iso",
    decimalPlaces: 2,
    delimiter: ",",
    includeHeader: true,
    filenameTemplate: "export-{YYYYMMDD}.csv",
    ...overrides,
  };
}

describe("buildGenericCsv: column order & headers", () => {
  it("renders columns in configured order with configured headers", () => {
    const csv = buildGenericCsv([row()], baseConfig());
    const lines = splitLines(csv);
    expect(lines[0]).toBe("Vendor,Amount");
    expect(lines[1]).toBe("Acme Co,10.00");
  });

  it("honors a reordered/renamed column list", () => {
    const csv = buildGenericCsv(
      [row()],
      baseConfig({
        columns: [
          { field: "glCode", header: "GL" },
          { field: "merchant", header: "Vendor" },
        ],
      })
    );
    const lines = splitLines(csv);
    expect(lines[0]).toBe("GL,Vendor");
    expect(lines[1]).toBe("6000,Acme Co");
  });
});

describe("buildGenericCsv: includeHeader", () => {
  it("omits the header row when includeHeader is false", () => {
    const csv = buildGenericCsv([row()], baseConfig({ includeHeader: false }));
    const lines = splitLines(csv);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("Acme Co,10.00");
  });
});

describe("buildGenericCsv: per-report grouping", () => {
  it("sums cadAmount/taxCad/reclaimableCad across a report's receipts, and sums amount + carries currency when every receipt shares one currency", () => {
    const rows = [
      row({ merchant: "First", amount: 10, currency: "USD", cadAmount: 10, taxCad: 1, reclaimableCad: 1 }),
      row({ merchant: "Second", amount: 20, currency: "USD", cadAmount: 20, taxCad: 2, reclaimableCad: 2 }),
    ];
    const csv = buildGenericCsv(
      rows,
      baseConfig({
        grouping: "per-report",
        columns: [
          { field: "report", header: "Report" },
          { field: "amount", header: "Amount" },
          { field: "currency", header: "Currency" },
          { field: "cadAmount", header: "CAD" },
          { field: "taxCad", header: "Tax" },
          { field: "reclaimableCad", header: "Reclaimable" },
        ],
      })
    );
    const lines = splitLines(csv);
    expect(lines).toHaveLength(2); // header + 1 collapsed row
    expect(lines[1]).toBe("Report One,30.00,USD,30.00,3.00,3.00");
  });

  // Finding 1 (HIGH, review): the old behavior summed the raw original-currency `amount`
  // across a report's receipts regardless of what currency each was in, and labeled the sum
  // with whichever currency the FIRST receipt happened to have — so 100 USD + 50 EUR shipped
  // to QuickBooks/Xero/NetSuite as "150 USD", a meaningless number. This test fails against
  // that old behavior (it would see amount="150.00" and currency="USD" instead of blanks).
  it("blanks amount and currency (but still sums the CAD-normalized cadAmount) when a report's receipts mix currencies", () => {
    const rows = [
      row({ merchant: "First", amount: 100, currency: "USD", cadAmount: 135, taxCad: 5, reclaimableCad: 5 }),
      row({ merchant: "Second", amount: 50, currency: "EUR", cadAmount: 72, taxCad: 3, reclaimableCad: 3 }),
    ];
    const csv = buildGenericCsv(
      rows,
      baseConfig({
        grouping: "per-report",
        columns: [
          { field: "report", header: "Report" },
          { field: "amount", header: "Amount" },
          { field: "currency", header: "Currency" },
          { field: "cadAmount", header: "CAD" },
          { field: "taxCad", header: "Tax" },
          { field: "reclaimableCad", header: "Reclaimable" },
        ],
      })
    );
    const lines = splitLines(csv);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("Report One,,,207.00,8.00,8.00");
  });

  it("takes the first receipt's value for per-receipt fields like merchant/glCode (documented rule)", () => {
    const rows = [
      row({ merchant: "First", glCode: "1111" }),
      row({ merchant: "Second", glCode: "2222" }),
    ];
    const csv = buildGenericCsv(
      rows,
      baseConfig({
        grouping: "per-report",
        columns: [
          { field: "merchant", header: "Vendor" },
          { field: "glCode", header: "GL" },
        ],
      })
    );
    const lines = splitLines(csv);
    expect(lines[1]).toBe("First,1111");
  });

  it("keeps separate reports as separate rows", () => {
    const rows = [
      row({ reportId: "r1", reportName: "Report One", amount: 10, cadAmount: 10 }),
      row({ reportId: "r2", reportName: "Report Two", amount: 5, cadAmount: 5 }),
    ];
    const csv = buildGenericCsv(
      rows,
      baseConfig({
        grouping: "per-report",
        columns: [
          { field: "report", header: "Report" },
          { field: "cadAmount", header: "CAD" },
        ],
      })
    );
    const lines = splitLines(csv);
    expect(lines).toHaveLength(3); // header + 2 reports
    expect(lines[1]).toBe("Report One,10.00");
    expect(lines[2]).toBe("Report Two,5.00");
  });
});

describe("buildGenericCsv: dateFormat", () => {
  const cfgFor = (dateFormat: GenericCsvConfig["dateFormat"]) =>
    baseConfig({ dateFormat, columns: [{ field: "date", header: "Date" }] });

  it("iso -> YYYY-MM-DD", () => {
    const csv = buildGenericCsv([row()], cfgFor("iso"));
    expect(splitLines(csv)[1]).toBe("2031-06-01");
  });

  it("us -> MM/DD/YYYY", () => {
    const csv = buildGenericCsv([row()], cfgFor("us"));
    expect(splitLines(csv)[1]).toBe("06/01/2031");
  });

  it("eu -> DD/MM/YYYY", () => {
    const csv = buildGenericCsv([row()], cfgFor("eu"));
    expect(splitLines(csv)[1]).toBe("01/06/2031");
  });
});

describe("buildGenericCsv: decimalPlaces", () => {
  it("formats numeric fields to the configured decimal places", () => {
    const csv0 = buildGenericCsv(
      [row({ amount: 10.456 })],
      baseConfig({ decimalPlaces: 0, columns: [{ field: "amount", header: "Amount" }] })
    );
    expect(splitLines(csv0)[1]).toBe("10");

    const csv3 = buildGenericCsv(
      [row({ amount: 10.4 })],
      baseConfig({ decimalPlaces: 3, columns: [{ field: "amount", header: "Amount" }] })
    );
    expect(splitLines(csv3)[1]).toBe("10.400");
  });
});

describe("buildGenericCsv: delimiter", () => {
  it("joins fields with a semicolon when configured", () => {
    const csv = buildGenericCsv([row()], baseConfig({ delimiter: ";" }));
    const lines = splitLines(csv);
    expect(lines[0]).toBe("Vendor;Amount");
    expect(lines[1]).toBe("Acme Co;10.00");
  });

  it("joins fields with a tab when configured", () => {
    const csv = buildGenericCsv([row()], baseConfig({ delimiter: "\t" }));
    const lines = splitLines(csv);
    expect(lines[0]).toBe("Vendor\tAmount");
    expect(lines[1]).toBe("Acme Co\t10.00");
  });

  it("quotes a value containing the tab delimiter itself", () => {
    const csv = buildGenericCsv(
      [row({ merchant: "Has\tTab" })],
      baseConfig({ delimiter: "\t" })
    );
    expect(splitLines(csv)[1]).toBe('"Has\tTab"\t10.00');
  });
});

describe("buildGenericCsv: billNo", () => {
  it("renders an empty string when the report has no BILL_NO", () => {
    const csv = buildGenericCsv(
      [row({ billNo: null })],
      baseConfig({ columns: [{ field: "billNo", header: "BillNo" }] })
    );
    expect(splitLines(csv)[1]).toBe("");
  });

  it("renders the stored BILL_NO when present", () => {
    const csv = buildGenericCsv(
      [row({ billNo: "20310601-001-EXP" })],
      baseConfig({ columns: [{ field: "billNo", header: "BillNo" }] })
    );
    expect(splitLines(csv)[1]).toBe("20310601-001-EXP");
  });
});

describe("buildGenericCsv: CSV escaping", () => {
  it("quotes a value containing the configured delimiter", () => {
    const csv = buildGenericCsv([row({ merchant: "Acme, Inc" })], baseConfig());
    expect(splitLines(csv)[1]).toBe('"Acme, Inc",10.00');
  });

  it("quotes and doubles embedded quote characters", () => {
    const csv = buildGenericCsv([row({ merchant: 'He said "hi"' })], baseConfig());
    expect(splitLines(csv)[1]).toBe('"He said ""hi""",10.00');
  });

  it("quotes a value containing a newline", () => {
    const csv = buildGenericCsv([row({ merchant: "line1\nline2" })], baseConfig());
    expect(splitLines(csv)[1]).toBe('"line1\nline2",10.00');
  });
});

describe("buildGenericCsv: UTF-8 BOM", () => {
  it("prepends the same UTF-8 BOM as src/lib/csv.ts's toCsv, so Excel renders non-ASCII correctly", () => {
    const csv = buildGenericCsv([row()], baseConfig());
    expect(csv.startsWith("﻿")).toBe(true);
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    // BOM is a prefix on the whole string, not its own CRLF line.
    expect(csv.slice(1)).toBe(`Vendor,Amount\r\nAcme Co,10.00\r\n`);
  });

  it("does not add a BOM to a genuinely empty export (no header, no rows)", () => {
    const csv = buildGenericCsv([], baseConfig({ includeHeader: false }));
    expect(csv).toBe("");
  });
});

describe("renderFilename", () => {
  it("renders {YYYYMMDD} from the given date", () => {
    const filename = renderFilename("export-{YYYYMMDD}.csv", new Date("2031-06-01T12:34:56.000Z"));
    expect(filename).toBe("export-20310601.csv");
  });

  it("leaves a template with no tokens untouched", () => {
    expect(renderFilename("static-export.csv", new Date("2031-06-01T00:00:00.000Z"))).toBe("static-export.csv");
  });
});

describe("FIELD_CATALOG", () => {
  it("has a projection for every documented field id", () => {
    const ids = [
      "date",
      "merchant",
      "glCode",
      "category",
      "amount",
      "currency",
      "cadAmount",
      "taxCad",
      "reclaimableCad",
      "jurisdiction",
      "entity",
      "department",
      "owner",
      "report",
      "reason",
      "reportTotalCad",
      "billNo",
      "exportedAt",
    ];
    expect(Object.keys(FIELD_CATALOG).sort()).toEqual(ids.sort());
  });

  it("defaults null string fields to empty string", () => {
    const cfg = baseConfig();
    expect(FIELD_CATALOG.category(row({ category: null }), cfg)).toBe("");
    expect(FIELD_CATALOG.jurisdiction(row({ jurisdiction: null }), cfg)).toBe("");
    expect(FIELD_CATALOG.department(row({ department: null }), cfg)).toBe("");
    expect(FIELD_CATALOG.reason(row({ reason: null }), cfg)).toBe("");
  });

  it("entity projects entityCode", () => {
    expect(FIELD_CATALOG.entity(row({ entityCode: "E9" }), baseConfig())).toBe("E9");
  });
});

describe("genericCsvAdapter: static shape", () => {
  it("carries the custom-csv canonical id and a generic label", () => {
    expect(genericCsvAdapter.id).toBe("custom-csv");
    expect(genericCsvAdapter.label).toBeTruthy();
  });
});

describe("genericCsvAdapter.validateConfig", () => {
  it("accepts a fully-specified valid config", () => {
    expect(() => genericCsvAdapter.validateConfig(baseConfig())).not.toThrow();
  });

  it("rejects a non-object config", () => {
    expect(() => genericCsvAdapter.validateConfig("nope")).toThrow(/must be an object/);
    expect(() => genericCsvAdapter.validateConfig(null)).toThrow(/must be an object/);
    expect(() => genericCsvAdapter.validateConfig(undefined)).toThrow(/must be an object/);
  });

  it("rejects an empty columns array", () => {
    expect(() => genericCsvAdapter.validateConfig(baseConfig({ columns: [] }))).toThrow(/columns/);
  });

  it("rejects a column whose field isn't in the catalog", () => {
    expect(() =>
      genericCsvAdapter.validateConfig(
        baseConfig({ columns: [{ field: "bogus" as never, header: "Bogus" }] })
      )
    ).toThrow(/unknown column field/);
  });

  it("rejects an invalid grouping", () => {
    expect(() => genericCsvAdapter.validateConfig(baseConfig({ grouping: "weekly" as never }))).toThrow(/grouping/);
  });

  it("rejects an invalid dateFormat", () => {
    expect(() => genericCsvAdapter.validateConfig(baseConfig({ dateFormat: "yyyy" as never }))).toThrow(
      /dateFormat/
    );
  });

  it("rejects an invalid delimiter", () => {
    expect(() => genericCsvAdapter.validateConfig(baseConfig({ delimiter: "|" as never }))).toThrow(/delimiter/);
  });

  it("rejects a non-integer or out-of-range decimalPlaces", () => {
    expect(() => genericCsvAdapter.validateConfig(baseConfig({ decimalPlaces: 1.5 }))).toThrow(/decimalPlaces/);
    expect(() => genericCsvAdapter.validateConfig(baseConfig({ decimalPlaces: -1 }))).toThrow(/decimalPlaces/);
    expect(() => genericCsvAdapter.validateConfig(baseConfig({ decimalPlaces: 7 }))).toThrow(/decimalPlaces/);
  });

  it("rejects an empty filenameTemplate", () => {
    expect(() => genericCsvAdapter.validateConfig(baseConfig({ filenameTemplate: "" }))).toThrow(
      /filenameTemplate/
    );
  });
});

describe("genericCsvAdapter registration", () => {
  it("is resolvable under all four non-sage target ids and is the SAME instance for each", () => {
    for (const id of ["quickbooks", "xero", "netsuite", "custom-csv"] as const) {
      expect(resolveAdapter(id)).toBe(genericCsvAdapter);
    }
  });
});
