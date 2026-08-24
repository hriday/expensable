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
