#!/usr/bin/env bash
set -euo pipefail
FILE="${1:?usage: restore-backup.sh <backup.sql.age> <age-identity-file>}"
IDENTITY="${2:?usage: restore-backup.sh <backup.sql.age> <age-identity-file>}"
read -r -p "This DROPS and recreates the 'expense' database from ${FILE}. Type 'restore' to continue: " CONFIRM
[ "$CONFIRM" = "restore" ] || { echo "aborted"; exit 1; }
docker compose -f docker-compose.prod.yml exec -T postgres \
  psql -U expense -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS expense WITH (FORCE);" -c "CREATE DATABASE expense OWNER expense;" >/dev/null </dev/null
age -d -i "$IDENTITY" "$FILE" | docker compose -f docker-compose.prod.yml exec -T postgres \
  psql -U expense -d expense -v ON_ERROR_STOP=1
echo "restore complete — restart the stack: docker compose -f docker-compose.prod.yml restart web worker"
