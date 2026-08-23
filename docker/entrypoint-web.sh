#!/bin/sh
set -e
npx tsx scripts/preflight-env.mjs
npx prisma migrate deploy
exec npx next start -p 3000
