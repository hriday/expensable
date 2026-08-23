// Live-API regression harness for the receipt scanner.
//
// For each image under tests/fixtures/receipts/*.{jpg,jpeg,png,pdf} that has a
// sibling <name>.expected.json, this script calls the real Claude API via
// scanReceiptFile() and diffs a handful of load-bearing fields against the
// expected values. It prints a pass/fail table and exits non-zero if any
// fixture fails.
//
// This is the ONLY place in the codebase that is allowed to call the live
// Anthropic API — unit and DB tests always inject a mock/stub. Run manually
// with `npm run scan:regression`; it is not part of `npm test` / `npm run
// test:db` and is never invoked by CI or by this task's automated checks.
import fs from "node:fs";
import path from "node:path";
import { scanReceiptFile } from "../src/lib/scan/scanner";
import type { Extraction } from "../src/lib/scan/schema";

const FIXTURES_DIR = path.join(__dirname, "..", "tests", "fixtures", "receipts");
const IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".pdf"];

// Categories fed to the prompt for suggestedCategoryName matching. Kept
// deliberately small and generic since fixtures aren't committed yet; expand
// alongside real fixtures if a test receipt needs a specific category.
const CATEGORIES = [
  { name: "Meals", description: "Food and beverage" },
  { name: "Travel", description: "Airfare, lodging, ground transportation" },
  { name: "Office Supplies", description: "Office supplies and equipment" },
  { name: "Other", description: "Anything that doesn't fit another category" },
];

interface ExpectedTax {
  type: string;
  amount: number;
}

interface Expected {
  merchant?: string;
  merchantNormalized?: string;
  currency?: string;
  jurisdiction?: string | null;
  total?: number;
  taxes?: ExpectedTax[];
}

interface Fixture {
  name: string;
  imagePath: string;
  expectedPath: string;
}

interface FixtureResult {
  name: string;
  pass: boolean;
  issues: string[];
}

function findFixtures(): Fixture[] {
  if (!fs.existsSync(FIXTURES_DIR)) return [];
  const fixtures: Fixture[] = [];
  for (const file of fs.readdirSync(FIXTURES_DIR)) {
    const ext = path.extname(file).toLowerCase();
    if (!IMAGE_EXTENSIONS.includes(ext)) continue;
    const base = file.slice(0, -ext.length);
    const expectedPath = path.join(FIXTURES_DIR, `${base}.expected.json`);
    if (!fs.existsSync(expectedPath)) continue;
    fixtures.push({ name: file, imagePath: path.join(FIXTURES_DIR, file), expectedPath });
  }
  return fixtures.sort((a, b) => a.name.localeCompare(b.name));
}

function diffScalar(field: string, actual: unknown, expected: unknown): string | null {
  if (expected === undefined) return null;
  const equal =
    typeof actual === "number" && typeof expected === "number"
      ? Math.abs(actual - expected) < 0.01
      : actual === expected;
  return equal ? null : `${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

function diffTaxes(actual: Extraction["taxes"], expected: ExpectedTax[]): string[] {
  const issues: string[] = [];
  for (const exp of expected) {
    const match = actual.find((t) => t.type === exp.type);
    if (!match) {
      issues.push(`taxes: missing expected ${exp.type} tax line`);
      continue;
    }
    if (Math.abs(match.amount - exp.amount) > 0.01) {
      issues.push(`taxes[${exp.type}].amount: expected ${exp.amount}, got ${match.amount}`);
    }
  }
  for (const act of actual) {
    if (!expected.some((e) => e.type === act.type)) {
      issues.push(`taxes: unexpected extra ${act.type} tax line (amount ${act.amount})`);
    }
  }
  return issues;
}

function diffExtraction(actual: Extraction, expected: Expected): string[] {
  const issues: string[] = [];
  for (const field of ["merchant", "merchantNormalized", "currency", "jurisdiction", "total"] as const) {
    const issue = diffScalar(field, actual[field], expected[field]);
    if (issue) issues.push(issue);
  }
  if (expected.taxes) issues.push(...diffTaxes(actual.taxes, expected.taxes));
  return issues;
}

function printTable(results: FixtureResult[]): void {
  console.log("\nScan regression results");
  console.log("-".repeat(64));
  for (const r of results) {
    console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name}`);
    for (const issue of r.issues) console.log(`      - ${issue}`);
  }
  console.log("-".repeat(64));
  const failed = results.filter((r) => !r.pass).length;
  console.log(`${results.length - failed}/${results.length} passed`);
}

async function main(): Promise<void> {
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log("ANTHROPIC_API_KEY is not set — skipping live scan regression.");
    return;
  }

  const fixtures = findFixtures();
  if (fixtures.length === 0) {
    console.log(
      `No fixtures with a sibling *.expected.json found under ${path.relative(process.cwd(), FIXTURES_DIR)} — nothing to check.`
    );
    return;
  }

  const results: FixtureResult[] = [];
  for (const fixture of fixtures) {
    const expected: Expected = JSON.parse(fs.readFileSync(fixture.expectedPath, "utf8"));
    try {
      const actual = await scanReceiptFile(fixture.imagePath, CATEGORIES);
      const issues = diffExtraction(actual, expected);
      results.push({ name: fixture.name, pass: issues.length === 0, issues });
    } catch (err) {
      results.push({ name: fixture.name, pass: false, issues: [err instanceof Error ? err.message : String(err)] });
    }
  }

  printTable(results);
  if (results.some((r) => !r.pass)) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
