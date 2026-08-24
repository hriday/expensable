import Papa from "papaparse";

// Finance-facing CSV round-trip for the categories section of the config bundle (see
// src/lib/config-io.ts's `categories` schema: name, description, glCode nullable, active
// boolean). Lets finance maintain GL categories in a chart-of-accounts spreadsheet and
// import/export them as CSV instead of hand-editing the JSON config bundle.

export type CategoryCsvRow = {
  name: string;
  description: string;
  glCode: string | null;
  active: boolean;
};

const HEADER = ["name", "description", "glCode", "active"] as const;

export function categoriesToCsv(rows: CategoryCsvRow[]): string {
  return Papa.unparse({
    fields: [...HEADER],
    data: rows.map((r) => [r.name, r.description, r.glCode ?? "", r.active ? "true" : "false"]),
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
    // Back-compat: accept a legacy `sageCode` column from an older chart-of-accounts CSV
    // exported before the sageCode -> glCode rename, falling back only when `glCode` itself
    // is absent from this CSV's header.
    const glCodeRaw = row.glCode ?? row.sageCode ?? "";
    return {
      name,
      description: row.description ?? "",
      glCode: glCodeRaw === "" ? null : glCodeRaw,
      active: row.active === "true",
    };
  });
}
