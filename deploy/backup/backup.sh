#!/bin/bash
# pipefail is load-bearing: without it a failed pg_dump still exits 0 through
# age, leaving a corrupt "successful" backup in the rotation.
set -euo pipefail
: "${BACKUP_AGE_RECIPIENT:?set BACKUP_AGE_RECIPIENT (age public key) in .env}"
: "${POSTGRES_PASSWORD:?set POSTGRES_PASSWORD in .env}"
STAMP=$(date -u +%Y%m%d-%H%M%S)
OUT="/backups/expense-${STAMP}.sql.age"

# L12: a .pgpass file (mode 600, this run's own — never PGPASSWORD sitting in the
# process environment for the lifetime of pg_dump) is libpq's supported non-interactive
# auth mechanism. Written fresh per run and removed on exit either way.
PGPASSFILE_TMP=$(mktemp)
trap 'rm -f "${PGPASSFILE_TMP}"' EXIT
echo "postgres:5432:expense:expense:${POSTGRES_PASSWORD}" > "${PGPASSFILE_TMP}"
chmod 600 "${PGPASSFILE_TMP}"
export PGPASSFILE="${PGPASSFILE_TMP}"

if ! pg_dump -h postgres -U expense -d expense --no-owner | age -r "${BACKUP_AGE_RECIPIENT}" > "${OUT}"; then
  rm -f -- "${OUT}"
  echo "BACKUP FAILED: pg_dump or age exited nonzero — no file kept" >&2
  exit 1
fi
echo "backup written: ${OUT} ($(wc -c < "${OUT}") bytes)"
KEEP="${BACKUP_KEEP:-30}"
ls -1t /backups/expense-*.sql.age 2>/dev/null | tail -n +$((KEEP + 1)) | xargs -r rm --
echo "retention: keeping newest ${KEEP}"
