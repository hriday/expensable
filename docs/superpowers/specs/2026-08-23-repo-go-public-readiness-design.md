# Repo Go-Public Readiness — Design (Spec D1)

**Status:** Design (brainstorming output) — awaiting review before `writing-plans`.

**Repo:** `expensable` (the open-source line). This is **sub-project 1 of workstream D** of the OSS
program (A config-provisioning, B pluggable-auth, C deploy-flexibility shipped). D's other
sub-projects — **D2 expensable.ca landing page** and **D3 hosted demo site** — get their own specs
later and are OUT of scope here.

## Goal

Make `github.com/hriday/expensable` safe and credible to flip **public**, then flip it — but only
behind a **fail-closed gate**: the repository goes public only if a secrets scan (working tree AND
full git history) and the repo-wide no-client-data guard are clean and CI is green. A public flip is
effectively irreversible (mirrors, forks, caches), so a provably-clean scan is a hard precondition.

## Scope

Repo hygiene + community health files + CI + a secrets/history scan gate + `package.json` identity
fixups + the gated auto-flip (and enabling GitHub Private Vulnerability Reporting). No product code
changes beyond metadata. The landing page (D2) and demo site (D3) are separate specs.

## Global Constraints

- **License = MIT** (© 2026 Hriday Balachandran). This is the committed license; the placeholder
  `LICENSE` is replaced.
- **Package identity:** `name` becomes `expensable`; `version` becomes `1.0.0-beta.1`.
- **Fail-closed gate:** the flip-to-public step runs ONLY after `gitleaks` (tree + full history),
  the `no-client-data` test, `npm test`, `npm run test:db`, `npm run build`, and `npm run lint` all
  pass. Any single failure aborts the flip and reports.
- **Auto-flip authorized:** the user has authorized flipping the repo public automatically once the
  gate is green (no separate manual approval step) — but the gate above is mandatory and fail-closed.
- **No client/DCBank data** may exist anywhere in the tree or history (the whole point of the scan).
- No new runtime dependencies in the app; scan/CI tooling lives in CI + a dev script only.

---

## 1. License & package identity

- Replace `LICENSE` with the standard **MIT License** text, `Copyright (c) 2026 Hriday Balachandran`.
- `package.json`: `"name": "expensable"`, `"version": "1.0.0-beta.1"`, add `"license": "MIT"`,
  `"repository": { "type": "git", "url": "https://github.com/hriday/expensable.git" }`,
  `"homepage": "https://expensable.ca"`, `"bugs": { "url": "https://github.com/hriday/expensable/issues" }`,
  and a one-line `"description"`. Do not touch scripts/deps.
- Grep the codebase for any remaining user-facing `"expense"`-as-product-name strings that should be
  `expensable` (do NOT rename the `expense` Postgres role/db in connection strings or the internal
  package-lock name churn beyond what `name` requires — scope to genuinely user-facing identity).

## 2. Community health files

- **README.md** — polish for a public audience: a one-line badges row (License-MIT, CI status), keep
  the existing feature list / quick-start, add a "Demo" line pointing at **expensable.ca** (the demo
  is D3 — the link is a forward placeholder, phrased as "coming soon" until D3 ships), a "Contributing"
  section linking `CONTRIBUTING.md`, and a "Security" line linking `SECURITY.md`. Keep it honest about
  beta status — but change the existing **"private beta"** wording to public-appropriate ("public
  beta" / "beta"), since a public repo describing itself as private beta is contradictory.
- **CONTRIBUTING.md** — dev setup (Node 22, Postgres 16, Redis optional, `npm ci --legacy-peer-deps`,
  `docker compose -f docker-compose.dev.yml up -d`, `npx prisma migrate deploy`, `npm run dev`); how to
  run checks (`npm test`, `npm run test:db` with the `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION`
  consent env note, `npm run build`, `npm run lint`); PR conventions (small PRs, tests required, the
  Co-Authored-By convention is optional for external contributors); a note that CI must be green.
- **SECURITY.md** — vulnerability disclosure via **GitHub Private Vulnerability Reporting**
  (Security → "Report a vulnerability"); state supported versions (the current beta line) and a
  coordinated-disclosure expectation. No email address exposed.
- **CODE_OF_CONDUCT.md** — Contributor Covenant v2.1, enforcement contact = the GitHub PVR / repo
  maintainer (no personal email in the file).
- **.github/ISSUE_TEMPLATE/** — a minimal `bug_report.md` + `feature_request.md`; **.github/PULL_REQUEST_TEMPLATE.md**
  — a short checklist (tests pass, no secrets/client data, docs updated).

## 3. CI pipeline (`.github/workflows/ci.yml`)

Trigger on `push` and `pull_request` to `main`. Node 22. One job (or a small matrix) that:
1. Checks out with full history (`fetch-depth: 0`) — needed for the history scan job.
2. `npm ci --legacy-peer-deps`.
3. `npm run lint`.
4. `npm run build`.
5. `npm test` (unit).
6. `npm run test:db` — with **service containers**: `postgres:16` (POSTGRES_USER/PASSWORD/DB matching
   `TEST_DATABASE_URL` = `postgresql://expense:expense@localhost:5433/expense_test`, health-checked)
   and `redis:7` (on 6380, matching the db suite's pinned `REDIS_URL`). Sets
   `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes, go ahead and reset the test db"` and the DB/redis
   URLs as job env. (The db suite's `setup.ts` runs `prisma db push --force-reset` + seeds + flushes,
   so no separate migrate step is needed for tests.)

Port mapping note: the suite expects Postgres on **5433** and Redis on **6380** (the dev/compose
ports); map the service containers to those host ports.

## 4. Secrets + history scan gate

- **CI job `secrets-scan`** using **gitleaks** (`gitleaks/gitleaks-action` or the CLI): scan the
  working tree AND the full commit history (`gitleaks detect --source . --redact`). A finding fails CI.
- A repo `.gitleaks.toml` (allowlist the known-safe placeholders in `.env.example`/`.env.production.example`
  and docs — e.g. `changeme`, `example.com`, `<TENANT_ID>` — so the scan doesn't false-positive on
  template values, while still catching real high-entropy secrets).
- Wire the existing **`tests/unit/no-client-data.test.ts`** into CI (it already runs under `npm test`)
  and call it out as a named gate condition.
- **`scripts/preflight-public.sh`** — a local, runnable version of the whole gate: gitleaks (tree +
  history), `npm run lint && npm run build && npm test && npm run test:db`, and an explicit
  `no-client-data` run. Exit non-zero on any failure. This is what the flip step consults locally.

## 5. Gated auto-flip to public

The FINAL step of the plan (its own task, run by the controller, not a subagent):
1. Ensure the branch/commits are pushed and **CI is green** on the head commit (query via
   `gh run list`/`gh run view` or the commit status API).
2. Run `scripts/preflight-public.sh` locally and require a clean exit (belt-and-suspenders with CI).
3. **Only if both are green:** `gh repo edit hriday/expensable --visibility public`, then enable
   Private Vulnerability Reporting: `gh api -X PUT repos/hriday/expensable/private-vulnerability-reporting`.
4. Report the scan summary + the new public URL. If ANY gate condition is dirty, **do not flip** —
   report exactly what failed and stop.

This step is fail-closed and idempotent (re-running when already public is a no-op / reported).

## 6. Testing & verification

- CI yaml is validated by a dry parse (`actionlint` if available, else a YAML parse) and by actually
  running green on the private repo before the flip.
- `gitleaks` runs clean on tree + history locally (the repo was carved as a fresh-history snapshot, so
  history is shallow — but scan it regardless).
- `no-client-data` + full unit + db suites stay green (they already are on `main`).
- `package.json` remains valid (`npm pkg get name version license` returns the new values; `npm ci`
  still resolves).
- A markdown-link sanity check on the new docs (no broken relative links).
- The flip step is verified by the reported public URL + PVR-enabled confirmation.

## 7. Out of scope

- **D2 expensable.ca landing page** and **D3 hosted demo site** (separate specs). The README demo link
  is a forward placeholder until D3.
- Any product/runtime code change beyond identity metadata.
- Release automation / publishing to npm / container registry (future).
- Verifying/building the demo seed data (that's D3's concern; this spec does not depend on it).
- Branch protection rules / required-status-checks configuration (can be added post-public; not gating
  the flip).

## Open decisions (resolved in brainstorming)

1. Scope = **D1 repo-readiness only**; D2 landing + D3 demo are separate later specs. ✅
2. License = **MIT**. ✅
3. **Auto-flip to public once the gate is green** (fail-closed on secrets/history scan +
   no-client-data + CI). ✅
4. Security contact = **GitHub Private Vulnerability Reporting** (enabled as part of the flip). ✅
5. Version = **1.0.0-beta.1**. ✅
