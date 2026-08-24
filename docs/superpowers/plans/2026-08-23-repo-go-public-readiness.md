# Repo Go-Public Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make `github.com/hriday/expensable` safe and credible to flip public, then flip it behind a fail-closed secrets/CI gate.

**Architecture:** Add MIT license + package identity, community health files, a CI workflow (Postgres+Redis service containers running the full suites), and a gitleaks tree+history secrets scan. The final task is a controller-run, fail-closed flip to public that only proceeds when every check is green.

**Tech Stack:** GitHub Actions, gitleaks, `gh` CLI, Node 22, existing npm scripts.

**Spec:** `docs/superpowers/specs/2026-08-23-repo-go-public-readiness-design.md`

## Global Constraints

- **License = MIT**, `Copyright (c) 2026 Hriday Balachandran`. Replace the placeholder LICENSE.
- **Package identity:** `name` → `expensable`; `version` → `1.0.0-beta.1`. Keep `"private": true` (guards against accidental `npm publish`; unrelated to repo visibility).
- **Fail-closed gate:** the flip runs ONLY after gitleaks (tree + full history), `no-client-data`, `npm test`, `npm run test:db`, `npm run build`, `npm run lint` all pass. Any failure aborts the flip.
- **Auto-flip authorized** by the user once the gate is green — but the gate is mandatory and fail-closed.
- **No client/DCBank data** anywhere in tree or history (the scan enforces this).
- **CI facts:** Node 22; `npm ci --legacy-peer-deps`; there is NO postinstall hook, so CI must run `npx prisma generate` before build/test (the Dockerfile does `npx prisma generate && npm run build`). The db suite needs Postgres on host port **5433** (`postgresql://expense:expense@localhost:5433/expense_test`) and Redis on **6380**, and the consent env `PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes, go ahead and reset the test db"`.
- No product/runtime code changes beyond identity metadata.

---

## File Structure

**Create:** `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `.github/ISSUE_TEMPLATE/bug_report.md`, `.github/ISSUE_TEMPLATE/feature_request.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `.github/workflows/ci.yml`, `.gitleaks.toml`, `scripts/preflight-public.sh`.
**Modify/replace:** `LICENSE` (→ MIT), `package.json` (identity fields), `README.md` (public polish).

---

## Task 1: License + package.json identity

**Files:**
- Replace: `LICENSE`
- Modify: `package.json`

- [ ] **Step 1: Replace `LICENSE`** with the standard MIT text:

```
MIT License

Copyright (c) 2026 Hriday Balachandran

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

- [ ] **Step 2: Edit `package.json` identity fields** — set `name`, `version`, add `license`/`repository`/`homepage`/`bugs`/`description`/`engines`; keep `"private": true`. Use `npm pkg set`:

```bash
npm pkg set name="expensable"
npm pkg set version="1.0.0-beta.1"
npm pkg set license="MIT"
npm pkg set description="Open-source, self-hosted corporate expense management — receipt scanning, approvals, and accounting export."
npm pkg set homepage="https://expensable.ca"
npm pkg set repository.type="git"
npm pkg set repository.url="https://github.com/hriday/expensable.git"
npm pkg set bugs.url="https://github.com/hriday/expensable/issues"
npm pkg set engines.node=">=22"
```

- [ ] **Step 3: Verify identity + that install/build still resolve**

```bash
npm pkg get name version license repository homepage   # expect the new values
npm ci --legacy-peer-deps                               # still resolves (name change is safe)
npx prisma generate && npm run build                    # green
npm run lint                                            # green
```
Expected: values updated; build + lint green. (`name` change may update `package-lock.json`'s root name — that is expected; commit it.)

- [ ] **Step 4: Commit** — `git add LICENSE package.json package-lock.json && git commit -m "chore: MIT license + expensable package identity (v1.0.0-beta.1)"` (Co-Authored-By trailer).

---

## Task 2: Community health files

**Files:**
- Modify: `README.md`
- Create: `CONTRIBUTING.md`, `SECURITY.md`, `CODE_OF_CONDUCT.md`, `.github/ISSUE_TEMPLATE/bug_report.md`, `.github/ISSUE_TEMPLATE/feature_request.md`, `.github/PULL_REQUEST_TEMPLATE.md`

**Interfaces:**
- Consumes: nothing. Produces docs referenced by the CI badge (Task 3) and the README.

- [ ] **Step 1: Polish `README.md`** — at the top under the title add a badges line and keep the existing content; change any **"private beta"** wording to **"public beta"** (a public repo can't be "private beta"); add **Contributing**, **Security**, and **Demo** sections. Badges + new sections:

```markdown
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/hriday/expensable/actions/workflows/ci.yml/badge.svg)](https://github.com/hriday/expensable/actions/workflows/ci.yml)
```

```markdown
## Demo

A hosted demo is coming soon at **[expensable.ca](https://expensable.ca)**.

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for dev setup and how to run the checks. Please open an issue to discuss substantial changes first.

## Security

Found a vulnerability? Please report it privately — see [SECURITY.md](SECURITY.md). Do not open a public issue for security reports.
```

Keep the existing "Status: pre-release / beta" note but drop the word "private".

- [ ] **Step 2: Create `CONTRIBUTING.md`:**

```markdown
# Contributing to Expensable

Thanks for your interest! Expensable is an open-source, self-hosted expense app.

## Dev setup

Requires **Node.js 22**, **Postgres 16**, and (optionally) **Redis 7**.

```bash
cp .env.example .env          # set a real AUTH_SECRET: openssl rand -base64 32
docker compose -f docker-compose.dev.yml up -d   # postgres + redis
npm ci --legacy-peer-deps
npx prisma generate
npx prisma migrate deploy
npm run dev
```

> The `--legacy-peer-deps` flag is required (a known peer-dependency conflict in the auth stack).

## Running the checks

```bash
npm run lint
npm run build
npm test                                          # unit tests
# DB integration tests reset a throwaway test database, so they require an explicit consent env var:
PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes, go ahead and reset the test db" npm run test:db
```

All of the above must pass; CI runs the same checks on every PR.

## Pull requests

- Keep PRs focused and small; describe the change and why.
- Add or update tests for behavior changes.
- Never commit secrets or real company data — CI runs a secrets scan and a no-client-data check that will fail the build.
- By contributing you agree your contributions are licensed under the project's MIT license.
```

- [ ] **Step 3: Create `SECURITY.md`:**

```markdown
# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities **privately** using GitHub's
[Private Vulnerability Reporting](https://github.com/hriday/expensable/security/advisories/new)
(the "Report a vulnerability" button under the repository's **Security** tab).

Do **not** open a public issue for security reports.

We aim to acknowledge reports within a few days and to coordinate a fix and disclosure timeline with you. Please give us a reasonable window to address the issue before any public disclosure.

## Supported versions

This project is in public beta (`1.0.x-beta`). Security fixes land on the latest release.
```

- [ ] **Step 4: Create `CODE_OF_CONDUCT.md`** — the Contributor Covenant v2.1 text verbatim, with the enforcement-contact line pointing to GitHub Private Vulnerability Reporting / the repository maintainers via the repo's Security tab (do NOT put a personal email in the file). (Use the official Contributor Covenant 2.1 markdown; replace the `[INSERT CONTACT METHOD]` placeholder with: "the repository maintainers via GitHub (open a private report under the Security tab)".)

- [ ] **Step 5: Create the issue + PR templates.**

`.github/ISSUE_TEMPLATE/bug_report.md`:
```markdown
---
name: Bug report
about: Something isn't working
labels: bug
---

**What happened?**

**What did you expect?**

**Steps to reproduce**
1.

**Environment** (version, Node, Postgres, deploy mode: Docker / bare-metal, Redis or Postgres queue driver)
```

`.github/ISSUE_TEMPLATE/feature_request.md`:
```markdown
---
name: Feature request
about: Suggest an idea
labels: enhancement
---

**Problem / use case**

**Proposed solution**

**Alternatives considered**
```

`.github/PULL_REQUEST_TEMPLATE.md`:
```markdown
## What & why

## Checklist
- [ ] `npm run lint`, `npm run build`, `npm test`, `npm run test:db` pass
- [ ] Tests added/updated for behavior changes
- [ ] No secrets or real company data committed
- [ ] Docs updated if needed
```

- [ ] **Step 6: Verify** — `npm test` (the `no-client-data` guard scans these new files — must stay green); check every relative link in the new/edited markdown resolves to a real file (`LICENSE`, `CONTRIBUTING.md`, `SECURITY.md`).

- [ ] **Step 7: Commit** — `git add README.md CONTRIBUTING.md SECURITY.md CODE_OF_CONDUCT.md .github/ && git commit -m "docs: community health files (README polish, CONTRIBUTING, SECURITY, CoC, templates)"` (Co-Authored-By trailer).

---

## Task 3: CI workflow

**Files:**
- Create: `.github/workflows/ci.yml`

**Interfaces:**
- Produces: a workflow named `CI` on `ci.yml` (the README badge references this exact filename).

- [ ] **Step 1: Create `.github/workflows/ci.yml`:**

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:
    branches: [main]

jobs:
  build-and-test:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:16
        env:
          POSTGRES_USER: expense
          POSTGRES_PASSWORD: expense
          POSTGRES_DB: expense_test
        ports:
          - 5433:5432
        options: >-
          --health-cmd "pg_isready -U expense" --health-interval 5s
          --health-timeout 5s --health-retries 10
      redis:
        image: redis:7
        ports:
          - 6380:6379
        options: >-
          --health-cmd "redis-cli ping" --health-interval 5s
          --health-timeout 5s --health-retries 10
    env:
      DATABASE_URL: postgresql://expense:expense@localhost:5433/expense
      TEST_DATABASE_URL: postgresql://expense:expense@localhost:5433/expense_test
      REDIS_URL: redis://localhost:6380
      PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION: "yes, go ahead and reset the test db"
      AUTH_SECRET: ci-not-a-real-secret-just-32-chars-min
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci --legacy-peer-deps
      - run: npx prisma generate
      - run: npm run lint
      - run: npm run build
      - run: npm test
      - run: npm run test:db
```

- [ ] **Step 2: Validate the workflow syntax** — if `actionlint` is available (`brew install actionlint`), run `actionlint .github/workflows/ci.yml`; otherwise validate YAML: `python3 -c "import yaml; yaml.safe_load(open('.github/workflows/ci.yml')); print('yaml ok')"`. Expected: no errors.

- [ ] **Step 3: Sanity-check the env against the db suite** — confirm `tests/db/setup.ts` reads `TEST_DATABASE_URL` (default `…:5433/expense_test`) and pins `REDIS_URL` to `…:6380`, matching the service ports above. (Read the file; do not change it.)

- [ ] **Step 4: Commit** — `git add .github/workflows/ci.yml && git commit -m "ci: GitHub Actions — lint, build, unit + db tests (Postgres 16 + Redis 7 services)"` (Co-Authored-By trailer). (The real green-run proof happens after push, before the flip — Task 5.)

---

## Task 4: Secrets + history scan gate

**Files:**
- Create: `.gitleaks.toml`, `scripts/preflight-public.sh`
- Modify: `.github/workflows/ci.yml` (add a `secrets-scan` job)

**Interfaces:**
- Consumes: the `ci.yml` from Task 3.
- Produces: `scripts/preflight-public.sh` (the local gate the flip step in Task 5 runs).

- [ ] **Step 1: Install gitleaks locally and run a baseline scan** to discover false positives:

```bash
brew install gitleaks
gitleaks detect --source . --redact --no-banner || true   # note any findings
gitleaks detect --source . --log-opts="--all" --redact --no-banner || true   # history scan
```
Record which findings (if any) are template placeholders in `.env.example`/`.env.production.example`/docs vs real secrets. (Expect only placeholders like `changeme`, example hosts — the repo was carved with no real secrets.)

- [ ] **Step 2: Create `.gitleaks.toml`** extending the default rules with an allowlist for the known-safe template values (adjust the regexes to the actual baseline findings from Step 1):

```toml
title = "expensable gitleaks config"

[extend]
useDefault = true

[allowlist]
description = "Template placeholders and example values — not real secrets"
paths = [
  '''\.env\.example''',
  '''\.env\.production\.example''',
  '''docs/.*''',
]
regexes = [
  '''changeme''',
  '''expense:expense@''',              # the throwaway local/test Postgres creds in examples/compose
  '''ci-not-a-real-secret''',
]
```

- [ ] **Step 3: Add a `secrets-scan` job to `.github/workflows/ci.yml`:**

```yaml
  secrets-scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - name: gitleaks (working tree + full history)
        uses: gitleaks/gitleaks-action@v2
        env:
          GITLEAKS_CONFIG: .gitleaks.toml
```

- [ ] **Step 4: Create `scripts/preflight-public.sh`** — the local, fail-closed gate:

```bash
#!/usr/bin/env bash
# Fail-closed gate that must pass before the repo is flipped public.
set -euo pipefail

echo "== gitleaks (working tree) =="
gitleaks detect --source . --config .gitleaks.toml --redact --no-banner
echo "== gitleaks (full history) =="
gitleaks detect --source . --config .gitleaks.toml --log-opts="--all" --redact --no-banner
echo "== lint / build =="
npm run lint
npm run build
echo "== unit tests (includes no-client-data guard) =="
npm test
echo "== db tests =="
PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes, go ahead and reset the test db" npm run test:db
echo "ALL GREEN — safe to flip public."
```
Make it executable: `chmod +x scripts/preflight-public.sh`.

- [ ] **Step 5: Run the local gate** — `./scripts/preflight-public.sh`. Expected: gitleaks clean on tree AND history, all suites green, final "ALL GREEN" line. (Requires the docker Postgres+Redis running for the db tests: `docker compose -f docker-compose.dev.yml up -d`.) If gitleaks flags a real secret, STOP and report — do not allowlist a real secret.

- [ ] **Step 6: Validate the updated workflow** (yaml parse / actionlint) and commit — `git add .gitleaks.toml scripts/preflight-public.sh .github/workflows/ci.yml && git commit -m "ci: fail-closed gitleaks secrets+history scan + preflight-public gate script"` (Co-Authored-By trailer).

---

## Task 5: Gated flip to public (CONTROLLER-RUN — not a subagent)

> **This task is executed by the SDD controller, not dispatched to an implementer** — it is an outward, effectively-irreversible action (making the repo public). It runs only after Tasks 1–4 are merged, pushed, and green.

**Files:** none (operational).

- [ ] **Step 1: Push and wait for CI green.** `git push origin main`, then poll CI on the head commit: `gh run list --branch main --limit 1` / `gh run watch` (or `gh api repos/hriday/expensable/commits/$(git rev-parse HEAD)/check-runs`). Require ALL check-runs `success` (build-and-test + secrets-scan).

- [ ] **Step 2: Run the local gate.** `docker compose -f docker-compose.dev.yml up -d && ./scripts/preflight-public.sh`. Require the "ALL GREEN" exit (0). This is belt-and-suspenders with CI — both must be clean.

- [ ] **Step 3: FAIL-CLOSED decision.** If EITHER Step 1 (CI) or Step 2 (local gate) is not fully green, **do not flip** — report exactly what failed and stop. Only proceed to Step 4 when both are green.

- [ ] **Step 4: Flip to public + enable Private Vulnerability Reporting:**

```bash
gh repo edit hriday/expensable --visibility public --accept-visibility-change-consequences
gh api -X PUT repos/hriday/expensable/private-vulnerability-reporting
```

- [ ] **Step 5: Verify + report.** `gh repo view hriday/expensable --json visibility,url` (expect `"public"`); confirm PVR enabled (`gh api repos/hriday/expensable/private-vulnerability-reporting` → 204/enabled). Report the public URL, the CI run URL, and the gitleaks tree+history clean summary.

---

## Self-Review notes (author)

- **Spec coverage:** §1 license/identity → T1; §2 community files → T2; §3 CI → T3; §4 secrets+history scan + preflight → T4; §5 gated flip + PVR → T5; §6 verification folded into each task's verify step. All covered. ✅
- **Fail-closed:** T5 Step 3 makes the flip conditional on BOTH CI green and the local preflight; T4's `set -euo pipefail` makes any check failure abort with non-zero. ✅
- **CI accuracy:** `npx prisma generate` before build/test (no postinstall hook); Postgres 5433 / Redis 6380 match `tests/db/setup.ts`; consent env set; `fetch-depth: 0` for the history scan. ✅
- **No placeholders:** LICENSE, CONTRIBUTING, SECURITY, templates, ci.yml, .gitleaks.toml, preflight script all given in full. CoC references the official Contributor Covenant 2.1 (well-known standard text) with the contact substitution specified. ✅
- **Type/name consistency:** README CI badge path `ci.yml` matches T3's filename; SECURITY.md advisory link + T5's PVR enable are consistent; `expensable`/`1.0.0-beta.1` used consistently. ✅
- **Irreversibility guard:** T5 is controller-run, fail-closed, and idempotent (re-run when already public is reported, not an error). ✅
