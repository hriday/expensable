import Papa from "papaparse";

// Finance-facing CSV round-trip for the categories section of the config bundle (see
// src/lib/config-io.ts's `categories` schema: name, description, sageCode nullable, active
// boolean). Lets finance maintain GL categories in a chart-of-accounts spreadsheet and
// import/export them as CSV instead of hand-editing the JSON config bundle.

export type CategoryCsvRow = {
  name: string;
  description: string;
  sageCode: string | null;
  active: boolean;
};

const HEADER = ["name", "description", "sageCode", "active"] as const;

export function categoriesToCsv(rows: CategoryCsvRow[]): string {
  return Papa.unparse({
    fields: [...HEADER],
    data: rows.map((r) => [r.name, r.description, r.sageCode ?? "", r.active ? "true" : "false"]),
  });
}

export function categoriesFromCsv(csv: string): CategoryCsvRow[] {
  const parsed = Papa.parse<Record<string, string>>(csv, { header: true, skipEmptyLines: true });

  const fields = parsed.meta.fields ?? [];
  if (!fields.includes("name")) {
    throw new Error("categoriesFromCsv: CSV is missing the required 'name' column/header");
  }

  return parsed.data.map((row, i) => {
    const name = (row.name ?? "").trim();
    if (name === "") {
      throw new Error(`categoriesFromCsv: row ${i + 1} has an empty 'name'`);
    }
    const sageCodeRaw = row.sageCode ?? "";
    return {
      name,
      description: row.description ?? "",
      sageCode: sageCodeRaw === "" ? null : sageCodeRaw,
      active: row.active === "true",
    };
  });
}
