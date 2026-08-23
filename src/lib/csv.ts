// RFC4180 CSV encoding: comma-separated fields, CRLF-terminated records, fields containing
// a comma, double-quote, or newline (LF or CR) are wrapped in double-quotes with embedded
// quotes doubled. A UTF-8 BOM is prefixed so Excel opens the file without mangling encoding.

export type CsvColumn = { key: string; label: string };

const NEEDS_QUOTING = /[",\r\n]/;

// CSV formula injection guard: Excel (and other spreadsheet apps) treat a cell whose first
// character is one of =+-@ as a formula. Finance opens these exports directly, and fields
// like `reason`/merchant are attacker-influenceable free text (e.g. a receipt's merchant
// name scraped from an image), so any such field gets a leading `'` to force text
// interpretation. Exempted: values that are themselves plain numbers (our own `.toFixed(2)`
// amount columns can legitimately start with `-` for negatives/refunds) - only `-` needs
// the exemption since `.toFixed(2)` never emits a leading `+`, `=`, or `@`.
// L4 (Plan 23 batch 7): a leading TAB (`\t`) or CR (`\r`) is ALSO a formula lead-in — Excel/
// Sheets strip it and evaluate the following `=`/`+`/`@` as a formula — so both are triggers.
const FORMULA_TRIGGER = /^[=+\-@\t\r]/;
const PURE_NUMBER = /^-?\d+(\.\d+)?$/;

function csvField(value: unknown): string {
  let raw = value === null || value === undefined ? "" : String(value);
  if (FORMULA_TRIGGER.test(raw) && !PURE_NUMBER.test(raw)) raw = `'${raw}`;
  if (!NEEDS_QUOTING.test(raw)) return raw;
  return `"${raw.replace(/"/g, '""')}"`;
}

export function toCsv(rows: Record<string, unknown>[], columns: CsvColumn[]): string {
  const header = columns.map((c) => csvField(c.label)).join(",");
  const lines = rows.map((row) => columns.map((c) => csvField(row[c.key])).join(","));
  return "﻿" + [header, ...lines].map((line) => `${line}\r\n`).join("");
}
