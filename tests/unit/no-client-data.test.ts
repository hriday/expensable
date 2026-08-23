import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

// OSS Spec A regression guard: the app is being de-client-ified for open-source release
// (see .superpowers/sdd/2026-08-22-oss-a-config-provisioning/). Task 1 replaced
// prisma/dimensions-seed-data.ts's DCBank/Pateno/DCPayments dimension list with a single
// generic DEFAULT entity - but a real deploy's actual bootstrap path is
// `prisma migrate deploy` (docker/entrypoint-web.sh), which replays every migration.sql
// file, NOT `prisma/dimensions-seed-data.ts`. `tests/db/setup.ts` uses `prisma db push
// --force-reset` instead, which skips migrations entirely - that gap is exactly how the
// sage_dimensions migration's hardcoded DCBank INSERTs survived Task 1's first pass
// undetected (see task-1-review.md). Task 3 widened this test from a handful of prisma
// sources to a full repo-wide scan (git-tracked files only, so untracked/gitignored local
// artifacts like `data/`'s runtime uploads never make this test machine-dependent) for the
// authoritative client-token set, after Task 3's discovery pass found real DCBank GL data
// checked into `artifacts/` and client tokens scattered across docs/config that the earlier,
// narrowly-scoped version of this test could never have caught. A client-specific literal
// reintroduced anywhere in the tracked tree now fails CI immediately.
//
// Task 2 deleted prisma/dcb-categories.ts (the file that used to carry DCBank/Pateno GL
// category comments) and genericized the seed's categories/users, so no exclusion is
// needed here any more.

const ROOT = path.resolve(__dirname, "../..");

// Exact client-token set (do not add generic demo first names like alice/bob/priya/kenneth -
// those are not client-identifying). Case-insensitive (`i` flag): a reintroduction in a
// different casing (e.g. "PATENO", "dcbank", "andrew") must still be caught - see the
// case-variant assertion below, which pins this down so it can't silently regress.
const CLIENT_DATA_PATTERN =
  /dcbank|DCBank|Pateno|DCPayments|dcbank\.ca|hriday@hriday\.org|new-emt|yyz-infra|Andrew|E10[05]|D0000/i;

// Path prefixes (relative to repo root, POSIX-style) excluded from the repo-wide scan:
// planning/spec docs that legitimately discuss the client migration history, and standard
// build/dependency/VCS directories.
const EXCLUDED_PREFIXES = ["docs/superpowers/", ".superpowers/", "node_modules/", ".next/", ".git/", "final/"];

// This file itself necessarily embeds the literal tokens (in the pattern below and in the
// comments explaining what it guards against) — exclude it from its own scan rather than
// writing the pattern/comments obliquely enough to dodge a self-match.
const SELF_PATH = path.relative(ROOT, __filename).split(path.sep).join("/");

function isExcluded(relPath: string): boolean {
  return relPath === SELF_PATH || EXCLUDED_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

// Only git-tracked files, so this test's result depends solely on repo content - never on
// gitignored local runtime artifacts (e.g. `data/`'s receipt/banking/archive uploads, which a
// developer's own machine may have populated with real-looking data while running the app).
function trackedFiles(): string[] {
  const out = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" });
  return out.split("\0").filter(Boolean);
}

describe("no-client-data guard (OSS Spec A)", () => {
  it("CLIENT_DATA_PATTERN is case-insensitive: alternate-case reintroductions must still match", () => {
    for (const variant of ["pateno", "PATENO", "dcbank", "DCBANK", "dcpayments", "andrew"]) {
      expect(CLIENT_DATA_PATTERN.test(variant), `expected pattern to match "${variant}"`).toBe(true);
    }
  });

  it("no git-tracked file in the repo (outside superpowers planning docs) contains a client-specific token", () => {
    const files = trackedFiles().filter((f) => !isExcluded(f));

    const violations: string[] = [];
    for (const relPath of files) {
      const full = path.join(ROOT, relPath);
      let content: string;
      try {
        content = fs.readFileSync(full, "utf8");
      } catch {
        continue; // e.g. broken symlink; not a text file we can scan
      }
      const lines = content.split("\n");
      lines.forEach((line, i) => {
        if (CLIENT_DATA_PATTERN.test(line)) {
          violations.push(`${relPath}:${i + 1}: ${line.trim()}`);
        }
      });
    }

    expect(files.length).toBeGreaterThan(0); // sanity: the scan actually found files
    expect(violations, `client-specific literals found:\n${violations.join("\n")}`).toEqual([]);
  });

  it("prisma/migrations never seed Category rows via INSERT (categories must come from seed/import, not a migration)", () => {
    const migrationsRoot = path.join(ROOT, "prisma/migrations");

    function walk(target: string): string[] {
      const stat = fs.statSync(target);
      if (stat.isFile()) return [target];
      const out: string[] = [];
      for (const entry of fs.readdirSync(target)) {
        const full = path.join(target, entry);
        const entryStat = fs.statSync(full);
        out.push(...(entryStat.isDirectory() ? walk(full) : [full]));
      }
      return out;
    }

    const sqlFiles = walk(migrationsRoot).filter((f) => f.endsWith(".sql"));

    const violations: string[] = [];
    for (const file of sqlFiles) {
      const content = fs.readFileSync(file, "utf8");
      const lines = content.split("\n");
      lines.forEach((line, i) => {
        if (/INSERT INTO\s+"Category"/i.test(line)) {
          violations.push(`${path.relative(ROOT, file)}:${i + 1}: ${line.trim()}`);
        }
      });
    }

    expect(sqlFiles.length).toBeGreaterThan(0); // sanity: the scan actually found migration files
    expect(violations, `Category INSERTs found in migrations:\n${violations.join("\n")}`).toEqual([]);
  });
});
