# Bare-metal deploy (no Docker, no Redis required)

This is the non-Docker path: run the app directly with Node and a
system-managed Postgres, with `systemd` supervising the process(es). It
exists alongside the Docker Compose runbook ([runbook.md](./runbook.md))
for operators who'd rather not run Docker at all, or who are deploying
onto a host that already has Postgres and a reverse proxy managed some
other way.

The deploy-flexibility work this doc describes (`QUEUE_DRIVER`,
`WORKER_MODE`) also means **Redis is optional** here — the default
config runs the job queue (receipt scan, email send, FX rate fetch,
mailbox polling, etc.) on Postgres, in the same process as the web
server. No second process, no Redis instance, one `systemd` unit.

For a quick local (non-systemd) bring-up rather than a full production
deploy, `./scripts/install.sh` automates prerequisite checks, `.env`
generation, and running migrations — see its own `--help`/header comment.
The manual steps below are for the real systemd/production path.

## 1. Prerequisites

- **Node 22** (matches the Dockerfile's `node:22-bookworm-slim` base
  image — install via [nodejs.org](https://nodejs.org),
  [nvm](https://github.com/nvm-sh/nvm), or your distro's Node 22
  package).
- **PostgreSQL 16** (matches the `postgres:16` image the Docker path
  uses), running locally or reachable over the network, with a database
  and user created for the app.
- **No Redis required.** Leave `REDIS_URL` unset and the app runs
  entirely on Postgres for both the database and the job queue — see
  §4 below.
- A dedicated, unprivileged system user to run the app as (the unit
  files in `deploy/systemd/` assume `expensable`):

  ```bash
  sudo useradd --system --create-home --shell /usr/sbin/nologin expensable
  ```

- A DNS A record for your public domain pointed at wherever your TLS
  proxy terminates, and your own reverse proxy (Caddy, nginx, or
  equivalent) — see §5.

## 2. Get the code and install dependencies

```bash
sudo install -d -o expensable -g expensable /opt/expensable
sudo -u expensable git clone <your-fork-or-mirror-url> /opt/expensable
cd /opt/expensable
sudo -u expensable npm ci --legacy-peer-deps
```

`--legacy-peer-deps` is required — `next-auth`'s beta release has a peer
dependency range that npm's default resolver rejects otherwise; this is
a pre-existing, known-safe conflict, not something specific to this
install method.

## 3. Configure `.env`

```bash
sudo -u expensable cp .env.example /opt/expensable/.env
```

Edit `/opt/expensable/.env`. At minimum:

- `DATABASE_URL` — point it at your Postgres instance, e.g.
  `postgresql://expensable:<password>@localhost:5432/expensable`.
- `AUTH_SECRET` — generate with `openssl rand -base64 32`. Boot
  validation (`src/lib/env.ts`) refuses to start if this is empty,
  shorter than 32 characters, or the literal word `changeme`.
- `APP_ENCRYPTION_KEY` — generate with `openssl rand -base64 32`.
  Boot validation requires this to decode to exactly 32 bytes whenever
  `NODE_ENV=production` — and `next start` (what `npm start` runs) sets
  `NODE_ENV=production` automatically if it isn't already set in the
  environment, so this applies here even though nothing exported it
  explicitly.
- `POSTGRES_PASSWORD` — for the same `NODE_ENV=production` reason above,
  boot validation requires this to be a non-empty, non-`changeme` value
  in production. On the Docker path this variable also feeds compose's
  interpolation of `DATABASE_URL`; on bare metal nothing reads it except
  that boot check, so any non-placeholder value works — but it must be
  set, or the process refuses to start.
- `APP_URL` (and `AUTH_TRUST_HOST=true`, which isn't in `.env.example`
  by default — add it) — your public HTTPS URL, exactly as your reverse
  proxy serves it. Boot validation requires a valid absolute URL here
  (or in `AUTH_URL`) in production; Auth.js callback URLs, email links,
  and Twilio webhook signature validation all derive from it.
- **Leave `REDIS_URL` unset.** With `QUEUE_DRIVER=auto` (the default —
  see §4) and no `REDIS_URL`, the app resolves to the Postgres queue
  driver and needs no Redis instance at all.
- Your chosen sign-in provider(s) — Microsoft Entra ID, Google, a generic
  OIDC provider, and/or email+password can each be turned on
  independently; see [../auth.md](../auth.md) for the full env-var
  matrix and [setup-azure.md](./setup-azure.md) for the Entra
  walkthrough — plus `ADMIN_EMAILS`, SMTP2Go, Twilio, and any other
  integration values per your environment — see
  [setup-smtp2go.md](./setup-smtp2go.md),
  [setup-twilio.md](./setup-twilio.md).

## 4. Single process vs. a separate worker

Two new env vars ([src/lib/env.ts](../../src/lib/env.ts) validates
both at boot) control this:

| Var | Default | Meaning |
|---|---|---|
| `QUEUE_DRIVER` | `auto` | `auto` picks the Postgres-backed driver when `REDIS_URL` is unset, else Redis. Force one explicitly with `redis` or `postgres`. `redis` requires `REDIS_URL` to be set. |
| `WORKER_MODE` | `embedded` | `embedded`: the web process also runs the job queue in-process (only takes effect on the Postgres driver — see below). `external`: run `src/worker.ts` as its own process instead. |

**Default (recommended for most bare-metal installs): one process.**
Leave `REDIS_URL` unset, `QUEUE_DRIVER=auto`, `WORKER_MODE=embedded`.
`npm start` runs `next start`, which — via
[src/instrumentation.ts](../../src/instrumentation.ts) — boots an
embedded, in-process worker on server startup whenever the resolved
queue driver is `postgres` and `WORKER_MODE` isn't `external`. That one
process serves HTTP, processes queued jobs (receipt scan, email send,
FX rate fetch, archive builds), and runs the mailbox-polling scheduler
if `EMAIL_POLL_ENABLED=1`. Install just
`deploy/systemd/expensable-web.service`.

**`WORKER_MODE=external`: two processes.** Set `WORKER_MODE=external`
in `.env` and additionally install
`deploy/systemd/expensable-worker.service`, which runs
`npx tsx src/worker.ts` (the same entry point `npm run worker:dev` uses
in development) as its own supervised process. Use this if you'd rather
isolate job processing from the web process's resource usage/restarts,
or if you're running the Redis driver (`QUEUE_DRIVER=redis` /
`REDIS_URL` set) — the embedded worker only ever starts when the
resolved driver is `postgres`, so a Redis-driver install always needs
`src/worker.ts` running as its own process regardless of `WORKER_MODE`.
Run only **one** worker process — the mailbox-polling job in particular
is not safe to run concurrently.

Jobs are processed **at-least-once** on both drivers: a stalled job (one
whose worker died or hung) is reclaimed and re-run by a later poll cycle,
so handlers are written to tolerate occasional re-execution — the same
behavior as Redis/BullMQ's stalled-job recovery.

## 5. Install the systemd units

```bash
sudo cp deploy/systemd/expensable-web.service /etc/systemd/system/
# Only if WORKER_MODE=external:
sudo cp deploy/systemd/expensable-worker.service /etc/systemd/system/
sudo systemctl daemon-reload
```

Both units expect the app at `/opt/expensable` (adjust
`WorkingDirectory=`/`EnvironmentFile=` in the unit files if you deployed
elsewhere), run as the `expensable` user, read secrets from
`/opt/expensable/.env` via `EnvironmentFile=`, and restart on failure.

## 6. Migrate, build, and start

```bash
cd /opt/expensable
sudo -u expensable npx prisma migrate deploy
sudo -u expensable npm run build
sudo systemctl enable --now expensable-web.service
# Only if WORKER_MODE=external:
sudo systemctl enable --now expensable-worker.service
```

Confirm it's up:

```bash
curl -s http://127.0.0.1:3000/api/health
# {"ok":true}
```

Seed base data (idempotent — the `homeCurrency` setting and a single
generic `Default` Sage dimension; creates no categories):

```bash
sudo -u expensable npx tsx prisma/seed.ts
```

Then finish setup in the admin UI — see [runbook.md §8](./runbook.md)
and [../configuration.md](../configuration.md) for the full first-boot
checklist (categories, entities/departments, managers, admin bootstrap
via `ADMIN_EMAILS`).

## 7. Reverse proxy and TLS

The app listens on plain HTTP on port 3000 (`next start`'s default) —
TLS termination is out of scope for the app itself; put a reverse proxy
in front of it. It must forward the `Host`, `X-Forwarded-Proto`, and
`X-Forwarded-Host` headers, allow request bodies up to at least
`MAX_UPLOAD_MB` (default 15 MB), and buffer large response headers
(Auth.js sign-in callbacks carry multi-KB `Set-Cookie` headers) — the
full obligations list is in [runbook.md §2](./runbook.md).

**Caddy** (handles TLS automatically via Let's Encrypt — a single
line):

```
expenses.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

**nginx** (TLS via your own certs, e.g. certbot):

```nginx
server {
    listen 80;
    server_name expenses.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name expenses.example.com;

    ssl_certificate     /etc/letsencrypt/live/expenses.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/expenses.example.com/privkey.pem;

    client_max_body_size 16m;
    add_header Strict-Transport-Security "max-age=63072000; includeSubDomains; preload" always;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_buffer_size 16k;
        proxy_buffers 8 16k;
        proxy_busy_buffers_size 32k;
    }
}
```

## 8. Postgres backups

There's no `backup` container/cron baked into this deploy path — set up
your own `pg_dump` on a schedule. A minimal root crontab entry:

```
17 3 * * * postgres pg_dump -Fc expensable | gzip > /var/backups/expensable/expensable-$(date +\%Y\%m\%d).sql.gz
```

Encrypt and/or ship backups off-host per your own retention policy — the
Docker runbook's approach (age-encrypted, nightly, with a documented
restore drill) in [runbook.md §10](./runbook.md) is a reasonable
template to adapt. Retain expense/tax records for **at least 6 years**
(the CRA's record-retention minimum) if this deploy handles real
expense data.

## 9. Logs

Both units log to `journald`:

```bash
journalctl -u expensable-web -f
journalctl -u expensable-worker -f   # only if WORKER_MODE=external
```

## 10. Optional: email-body PDF rendering

A forwarded email with no usable attachment renders to a PDF (the
receipt evidence) via headless Chromium before falling back to a
plain-text strip. This is **optional** — with no Chromium binary
present, it degrades to the text-only fallback automatically; nothing
else in the pipeline depends on it. If you want PDF rendering, install a
Chromium binary and point `CHROMIUM_PATH` at it in `.env` (unset
`EMAIL_BODY_PDF=false` to force the text-only fallback even when
Chromium is present).

## 11. Upgrades

```bash
cd /opt/expensable
sudo -u expensable git pull
sudo -u expensable npm ci --legacy-peer-deps
sudo -u expensable npx prisma migrate deploy
sudo -u expensable npm run build
sudo systemctl restart expensable-web.service
sudo systemctl restart expensable-worker.service   # only if WORKER_MODE=external
```
