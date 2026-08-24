import { describe, it, expect } from "vitest";
import { categoriesToCsv, categoriesFromCsv } from "@/lib/config-csv";

describe("categoriesToCsv / categoriesFromCsv", () => {
  it("round-trips a 2-row set", () => {
    const rows = [
      { name: "Travel", description: "Flights, hotels, ground transport", glCode: "5010", active: true },
      { name: "Meals", description: "Client meals & team meals", glCode: null, active: false },
    ];
    const csv = categoriesToCsv(rows);
    expect(categoriesFromCsv(csv)).toEqual(rows);
  });

  it("throws with a message mentioning name when the name header is missing", () => {
    const csv = "description,glCode,active\r\nFoo,5010,true\r\n";
    expect(() => categoriesFromCsv(csv)).toThrow(/name/);
  });

  it("throws when a row has an empty name", () => {
    const csv = "name,description,glCode,active\r\n,Foo,5010,true\r\n";
    expect(() => categoriesFromCsv(csv)).toThrow(/name/);
  });

  it("survives a value containing a comma via CSV quoting", () => {
    const rows = [
      { name: "Travel", description: "Flights, hotels, and ground transport", glCode: "5010", active: true },
    ];
    const csv = categoriesToCsv(rows);
    expect(csv).toContain('"Flights, hotels, and ground transport"');
    expect(categoriesFromCsv(csv)).toEqual(rows);
  });

  it("serializes header row as name,description,glCode,active", () => {
    const csv = categoriesToCsv([]);
    expect(csv.split(/\r?\n/)[0]).toBe("name,description,glCode,active");
  });

  it("maps an empty glCode cell to null and parses active from true/false strings", () => {
    const csv = "name,description,glCode,active\r\nOffice,Office supplies,,false\r\n";
    expect(categoriesFromCsv(csv)).toEqual([
      { name: "Office", description: "Office supplies", glCode: null, active: false },
    ]);
  });
});
