#!/usr/bin/env bash
#
# Expensable — bare-metal install helper.
#
# Bootstraps a local / bare-metal run without Docker: checks prerequisites,
# writes a .env with freshly generated secrets, installs dependencies, and
# runs the database migrations. Idempotent and non-destructive — it never
# overwrites an existing .env and never drops data.
#
# Usage:
#   ./scripts/install.sh            # interactive, from the repo root
#
# For a production systemd deploy (dedicated user, reverse proxy, backups),
# follow docs/deploy/bare-metal.md instead — this script covers the app
# bring-up, not the OS-level hardening.

set -euo pipefail

# ---- pretty output -------------------------------------------------------
if [ -t 1 ]; then
  B=$'\033[1m'; DIM=$'\033[2m'; GRN=$'\033[32m'; YLW=$'\033[33m'; RED=$'\033[31m'; RST=$'\033[0m'
else
  B=""; DIM=""; GRN=""; YLW=""; RED=""; RST=""
fi
step() { printf "\n${B}==>${RST} %s\n" "$1"; }
ok()   { printf "  ${GRN}ok${RST}  %s\n" "$1"; }
warn() { printf "  ${YLW}!!${RST}  %s\n" "$1"; }
die()  { printf "\n${RED}error:${RST} %s\n" "$1" >&2; exit 1; }

# ---- run from the repo root ---------------------------------------------
cd "$(dirname "$0")/.."
[ -f package.json ] || die "run this from the Expensable repo (package.json not found)"
[ -f .env.example ] || die ".env.example is missing — is this a full checkout?"

printf "${B}Expensable — bare-metal install${RST}\n"
printf "${DIM}This sets up a local run. For a systemd/production deploy see docs/deploy/bare-metal.md${RST}\n"

# ---- 1. prerequisites ----------------------------------------------------
step "Checking prerequisites"

command -v node >/dev/null 2>&1 || die "Node.js is not installed. Install Node 22 (nodejs.org / nvm)."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" = "22" ]; then
  ok "Node $(node -v)"
else
  warn "Node $(node -v) detected — the app targets Node 22. Other majors may work but are untested."
fi

command -v npm >/dev/null 2>&1 || die "npm is not installed (it ships with Node)."
ok "npm $(npm -v)"

command -v openssl >/dev/null 2>&1 || die "openssl is required to generate secrets."
ok "openssl present"

if command -v psql >/dev/null 2>&1; then
  ok "psql present ($(psql --version | awk '{print $3}'))"
else
  warn "psql not found — that's fine if your Postgres is remote, but you'll need Postgres 16 reachable."
fi

# ---- 2. .env -------------------------------------------------------------
step "Configuring .env"

gen_secret() { openssl rand -base64 32; }

if [ -f .env ]; then
  ok ".env already exists — leaving it untouched"
  ENV_PREEXISTING=1
else
  cp .env.example .env
  ENV_PREEXISTING=0
  # Fill the two required secrets in place (portable sed: write to a temp file).
  AUTH_SECRET_VAL="$(gen_secret)"
  APP_ENC_VAL="$(gen_secret)"
  awk -v a="$AUTH_SECRET_VAL" -v k="$APP_ENC_VAL" '
    /^AUTH_SECRET=/        { print "AUTH_SECRET=" a; next }
    /^#?APP_ENCRYPTION_KEY=/ { print "APP_ENCRYPTION_KEY=" k; next }
    { print }
  ' .env > .env.tmp && mv .env.tmp .env
  # Ensure APP_ENCRYPTION_KEY exists even if the template only mentions it in a comment.
  grep -q '^APP_ENCRYPTION_KEY=' .env || printf 'APP_ENCRYPTION_KEY=%s\n' "$APP_ENC_VAL" >> .env
  ok "wrote .env with a fresh AUTH_SECRET and APP_ENCRYPTION_KEY"
  warn "Set DATABASE_URL in .env to point at your Postgres 16 database before continuing."
  printf "      ${DIM}default in .env.example: postgresql://expense:expense@localhost:5433/expense${RST}\n"
fi

# ---- 3. dependencies -----------------------------------------------------
step "Installing dependencies (npm ci --legacy-peer-deps)"
# --legacy-peer-deps is required: next-auth's beta peer range trips npm's default resolver.
npm ci --legacy-peer-deps
ok "dependencies installed"

step "Generating the Prisma client"
npx prisma generate >/dev/null
ok "prisma client generated"

# ---- 4. database ---------------------------------------------------------
step "Applying database migrations (prisma migrate deploy)"
if npx prisma migrate deploy; then
  ok "migrations applied"
else
  die "Could not reach the database. Check DATABASE_URL in .env, confirm Postgres 16 is running,
       and that the database and user exist. Example (adjust to your Postgres auth):
         createdb expense
         psql -c \"CREATE USER expense WITH PASSWORD 'expense'; GRANT ALL ON DATABASE expense TO expense;\"
       Then re-run: ./scripts/install.sh"
fi

step "Seeding base settings (idempotent — no categories, no company data)"
npx tsx prisma/seed.ts
ok "base settings seeded"

# ---- done ----------------------------------------------------------------
printf "\n${GRN}${B}Done.${RST}\n\n"
printf "Start the app:\n"
printf "  ${B}npm run dev${RST}    ${DIM}# development, hot reload → http://localhost:3000${RST}\n"
printf "  ${B}npm run build && npm start${RST}   ${DIM}# production build${RST}\n\n"
if [ "${ENV_PREEXISTING:-0}" = "0" ]; then
  printf "First sign-in: set ${B}ADMIN_EMAILS${RST} in .env, then finish setup in Admin → Configuration.\n"
  printf "See ${B}docs/configuration.md${RST} for the first-boot checklist.\n\n"
fi
