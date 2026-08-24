# Operator runbook: production deployment

This runbook takes you from a clean Ubuntu server to a running, backed-up
production instance of the expense app, and covers the day-2 operations
(upgrades, backups, restore drills) after that. It assumes:

- You build the container image on your Mac and ship it to the server —
  there is no CI/registry push in this setup.
- The server runs the app stack only; you provide and operate the
  TLS-terminating reverse proxy yourself.

> **Known footguns — read before you start**
>
> - **`APP_URL` must exactly match** the public HTTPS URL your proxy
>   serves (scheme, host, no trailing slash surprises). Auth.js callback
>   URLs, email links, and Twilio webhook signature validation all derive
>   from it — a mismatch breaks login or silently fails Twilio signature
>   checks.
> - **`env_file:` in compose does NOT interpolate.** `DATABASE_URL` in
>   `.env` will *not* pick up `POSTGRES_PASSWORD` automatically — you
>   must paste the same password into both keys literally.
> - **`POSTGRES_PASSWORD` must be hex, not base64.** Base64 can contain
>   `/`, `+`, `=`, which corrupt the `postgresql://user:pass@host/db` URI
>   in `DATABASE_URL`. Always generate it with `openssl rand -hex 16`.
> - **Never set `SEED_DEMO=1` in production.** It creates demo users,
>   demo categories, and demo receipts — fine in dev, not on a server
>   with real client data.

## 1. Prerequisites

**On your Mac:**

- Docker Desktop (provides `docker buildx` for cross-platform builds).
- `age`, for generating the backup encryption keypair:

  ```bash
  brew install age
  ```

**On the server:**

- Ubuntu 22.04+, amd64.
- Docker Engine + the Docker Compose plugin:

  ```bash
  curl -fsSL https://get.docker.com | sudo sh
  sudo usermod -aG docker $USER   # log out and back in to pick this up
  docker compose version          # confirms the compose plugin is present
  ```

- `age`, for decrypting backups during restore drills and disaster
  recovery (the encrypt side runs inside the backup container, but
  `scripts/restore-backup.sh` runs `age -d` on the host executing it):

  ```bash
  sudo apt install -y age
  ```

- A DNS A record for your public domain pointed at wherever your TLS
  proxy terminates (the proxy host — which may or may not be this same
  server).
- Your own reverse proxy, able to reach this server on `WEB_BIND`
  (default `127.0.0.1:3000`, so if the proxy runs elsewhere it needs
  network access to this host on that port).

## 2. Reverse proxy / TLS (you provide)

The stack serves **plain HTTP** on `WEB_BIND` (default
`127.0.0.1:3000`, loopback-only) — TLS termination is deliberately out
of scope for this stack. You must run your own reverse proxy in front
of it.

Your proxy **must**:

1. Terminate HTTPS for the public domain.
2. Forward requests to `WEB_BIND` (`127.0.0.1:3000` by default).
3. Pass through the `Host`, `X-Forwarded-Proto`, and `X-Forwarded-Host`
   headers unchanged/set correctly.
4. Allow request bodies up to at least `MAX_UPLOAD_MB` (default 15 MB —
   e.g. nginx needs `client_max_body_size 16m` to give some headroom
   above the app's own limit).
5. Redirect HTTP → HTTPS.
6. Buffer upstream response headers of at least ~16KB — Auth.js sign-in
   callback responses carry multiple large `Set-Cookie` headers (see the
   comment in the example below). With nginx defaults this surfaces as a
   502 on `/api/auth/callback/*` for a subset of users.
7. Set HSTS at the proxy — `add_header Strict-Transport-Security
   "max-age=63072000; includeSubDomains; preload" always;`. The app also
   emits HSTS and the other security headers (CSP, X-Frame-Options,
   X-Content-Type-Options, Referrer-Policy) from `next.config.ts`, but
   HSTS is only honored on an HTTPS response — since the app answers plain
   HTTP behind the proxy, the proxy is the layer that actually delivers it
   over TLS. Setting it at BOTH layers is intentional (defense in depth);
   they carry the same directive so there is no conflict. The HTTP→HTTPS
   redirect (obligation 5) is what makes HSTS meaningful — keep both.

`APP_URL` and `AUTH_TRUST_HOST=true` in `.env` are what make this work
end-to-end: `AUTH_TRUST_HOST=true` tells Auth.js to trust the forwarded
`Host`/`Proto` headers your proxy sets, and `APP_URL` (which must
exactly match the public URL the proxy serves) is used to build auth
callback URLs, email links, and to validate Twilio webhook signatures.

Minimal nginx example demonstrating all six obligations above:

```nginx
server {
    listen 80;
    server_name expenses.example.com;
    return 301 https://$host$request_uri;   # (5) HTTP -> HTTPS
}

server {
    listen 443 ssl;
    server_name expenses.example.com;

    ssl_certificate     /etc/letsencrypt/live/expenses.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/expenses.example.com/privkey.pem;

    client_max_body_size 16m;               # (4) >= MAX_UPLOAD_MB

    # (7) HSTS at the TLS layer (only honored over HTTPS). `always` so it is
    # sent on error responses too. Matches the app's own next.config.ts value.
    add_header Strict-Transport-Security "max-age=63072000; includeSubDomains; preload" always;

    location / {
        proxy_pass http://127.0.0.1:3000;   # (2) forward to WEB_BIND
        proxy_set_header Host $host;                       # (3)
        proxy_set_header X-Forwarded-Proto $scheme;         # (3)
        proxy_set_header X-Forwarded-Host $host;            # (3)

        # (6) REQUIRED: the Auth.js sign-in callback response carries several
        # large Set-Cookie headers (the encrypted session JWT alone can exceed
        # 4KB and is chunked across multiple cookies; token size grows with
        # the user's OAuth/OIDC provider claims/groups, e.g. Entra). nginx's
        # default proxy_buffer_size (one 4k/8k page) overflows on those
        # responses and returns "502 Bad Gateway" on /api/auth/callback/*
        # for exactly the users with larger tokens — the error log shows
        # "upstream sent too big header while reading response header from
        # upstream".
        proxy_buffer_size 16k;
        proxy_buffers 8 16k;
        proxy_busy_buffers_size 32k;
    }
}
```

## 3. Disk encryption — REQUIRED, verify before first deploy

The server stores PII: receipt/cheque images, encrypted banking
ciphertext, and the Postgres database itself. **The underlying disk
must be encrypted at rest before you deploy anything.**

**Cloud server (e.g. AWS EBS):** confirm the volume-encryption flag
through the provider, e.g.:

```bash
aws ec2 describe-volumes --query 'Volumes[].Encrypted'
```

(or the equivalent check in your cloud provider's console for
DigitalOcean, GCP, Azure, etc.) — every volume attached to the instance
must report encrypted.

**Bare metal:** the root/data volume must be LUKS-encrypted. Verify:

```bash
lsblk -o NAME,FSTYPE,MOUNTPOINT | grep crypt
cryptsetup status <mapper>
```

**If either check fails, STOP — do not deploy.** Provision or
re-provision the disk with encryption enabled before proceeding.

## 4. Build on the Mac

```bash
docker buildx build --platform linux/amd64 -t expense:<version> --load .
docker save expense:<version> | gzip | ssh <server> 'gunzip | docker load'
```

Then, on the server:

```bash
docker tag expense:<version> expense:latest
```

(`docker-compose.prod.yml` runs both `web` and `worker` from
`expense:latest`.)

## 5. First deploy

On the server, copy the deploy files into `/opt/expense`:

```bash
# on the server — create the target owned by your (non-root) user:
sudo install -d -o "$USER" /opt/expense /opt/expense/scripts
# from your Mac:
scp docker-compose.prod.yml .env.production.example <server>:/opt/expense/
scp -r deploy <server>:/opt/expense/
scp scripts/restore-backup.sh <server>:/opt/expense/scripts/
```

On the server:

```bash
cd /opt/expense
cp .env.production.example .env
```

Fill in `.env` section by section:

- **Deployment (compose interpolation) block** —
  - `POSTGRES_PASSWORD`: generate with `openssl rand -hex 16` (hex
    only — see footguns above).
  - `BACKUP_AGE_RECIPIENT`: generate an age keypair **on your Mac**
    (never on the server):

    ```bash
    age-keygen -o backup-key.txt
    ```

    Paste the public key (`age1…` line) into `BACKUP_AGE_RECIPIENT`.
    Store `backup-key.txt` (the private key) in your company password
    manager — it must never touch the server.
  - `BRANDING_HOST_DIR`: copy your client's branding directory onto the
    server (e.g. `branding-<client>/`, containing `logo.svg`,
    `login-bg.svg`, `theme.json`) and point `BRANDING_HOST_DIR` at it.
  - `BACKUP_KEEP`: number of nightly backups to retain (defaults to 30
    if left unset).
- **App block** —
  - `DATABASE_URL`: paste the *same* password you set in
    `POSTGRES_PASSWORD` literally into the connection string (`env_file`
    does not interpolate — see footguns above).
  - `APP_URL`: your public HTTPS URL, exactly as the proxy serves it.
  - `AUTH_URL`: the SAME public HTTPS URL — required; without it the
    sign-in/callback URLs are built against `localhost:3000` and O365
    login breaks with an `OAuthCallbackError` at a localhost address
    (found the hard way on the first real deploy).
  - `AUTH_SECRET` and `APP_ENCRYPTION_KEY`: each generated with
    `openssl rand -base64 32`.
  - `BRANDING_OVERRIDES_DIR=/data/branding-overrides`: portal-uploaded
    branding assets — leave as-is; persisted in the branding-overrides
    volume.
  - Your chosen sign-in provider(s) — Microsoft Entra ID
    (`AUTH_MICROSOFT_ENTRA_ID_ID/SECRET/ISSUER`), Google
    (`AUTH_GOOGLE_ID/SECRET`), a generic OIDC provider
    (`AUTH_OIDC_ISSUER/ID/SECRET/NAME`), and/or email+password
    (`AUTH_PASSWORD_ENABLED`) — see [../auth.md](../auth.md) for the full
    matrix and [setup-azure.md](./setup-azure.md) for the Entra
    walkthrough, plus `ADMIN_EMAILS`, Twilio, SMTP2Go, and API key values
    per your environment.

Bring the stack up:

```bash
docker compose -f docker-compose.prod.yml up -d
```

Verify locally on the server:

```bash
curl -s http://127.0.0.1:3000/api/health
# {"ok":true}
```

Then verify through your proxy:

```bash
curl -s https://<domain>/api/health
```

Migrations run automatically on container start (`prisma migrate
deploy` inside `docker/entrypoint-web.sh`, before `next start`) — confirm:

```bash
docker compose -f docker-compose.prod.yml logs web | grep migrate
```

**Email-body PDF rendering (Plan 17).** A forwarded email with no usable
attachment renders to a PDF (the receipt evidence) via headless Chromium
before falling back to a plain-text strip — same across every
environment, nothing you need to generate per-deploy:

| Key | Default | Notes |
| --- | --- | --- |
| `EMAIL_BODY_PDF` | unset = ON as soon as a Chromium binary is found | Set to `false` to force the plain-text fallback even when Chromium is present. |
| `CHROMIUM_PATH` | `/usr/bin/chromium` — already set by the runtime image | Only needs overriding if running the worker outside that image. |

## 6. Sandbox + production

If you're standing up a sandbox/staging environment alongside production
(recommended before onboarding a new client, or before any change that
touches auth, encryption, or the mailbox intake), treat it as a fully
independent stack with its own `.env` — **never share values between
environments.** A sandbox and production sharing a secret is a path for
sandbox data (or a sandbox compromise) to touch real client data.

**Must differ per environment:**

| Key | Why |
| --- | --- |
| `APP_URL` | Each environment has its own public URL; auth callbacks, email links, and Twilio signature validation all derive from it. |
| `AUTH_SECRET` | Session/JWT signing — a shared secret lets a sandbox session token work against prod. |
| `APP_ENCRYPTION_KEY` | Field-level encryption for banking numbers — a shared key lets sandbox decrypt prod ciphertext (or vice versa). |
| `POSTGRES_PASSWORD` | Each environment's own database credential. |
| `BACKUP_AGE_RECIPIENT` | Generate a **separate age keypair per environment** (`age-keygen -o backup-key.txt`, per environment) so a sandbox private key can never decrypt prod backups. |
| `RECEIPTS_MAILBOX` | Each environment needs its own shared mailbox — e.g. `receipts-sandbox@…` for sandbox vs. `receipts@…` for prod — never point both environments at the same mailbox. |
| `EMAIL_FROM` | Keep transactional email visibly distinguishable per environment. |
| Your auth provider's client credentials (e.g. `AUTH_MICROSOFT_ENTRA_ID_ID` / `_SECRET`, `AUTH_GOOGLE_ID` / `_SECRET`, `AUTH_OIDC_ID` / `_SECRET`) | Two separate app registrations/OAuth clients, one per environment — see below. |

The rule applies to whichever provider(s) you've configured — see
[../auth.md](../auth.md) for the full matrix. The worked example below is
Entra, since it's also what the mailbox-intake integration
([setup-email-in.md](./setup-email-in.md)) requires regardless of which
provider(s) handle interactive sign-in.

**Separate Azure app registrations (Entra example).** Sandbox and
production each need their own Entra app registration (repeat
[setup-azure.md](./setup-azure.md) for each), each with:

- its own redirect URI (pointing at that environment's `APP_URL`),
- its own client secret,
- its own Graph `Mail.Read`/`Mail.ReadWrite` application permission grant
  (see [setup-email-in.md](./setup-email-in.md)), and
- its own Application Access Policy, scoped to a security group
  containing **only that environment's** receipts mailbox.

Never reuse one app registration's credentials across both environments —
each mailbox-scoping policy is tied to a specific `AppId`, so mixing them
up either breaks polling or (worse) grants one environment's app access to
the other's mailbox.

**Twilio.** A Twilio webhook points at exactly one URL, so
text-a-receipt is effectively **prod-only** unless you purchase a second
Twilio number dedicated to sandbox (see
[setup-twilio.md](./setup-twilio.md)).

**Co-hosting on one server.** Two separate servers is the recommended
topology, but co-hosting both environments on one host works if you give
each its own deploy directory (each with its own literal `.env` — the
compose file's `env_file: .env` is a fixed relative path, so containers
only pick up the right values if each environment runs from its own
directory) and its own Docker Compose **project name** and `WEB_BIND`
port — named volumes are namespaced by project automatically, so there's
no collision:

```bash
# /opt/expense-sandbox/.env has EMAIL_POLL_ENABLED etc. set for sandbox
cd /opt/expense-sandbox && docker compose -p expense-sandbox -f docker-compose.prod.yml up -d

# /opt/expense-prod/.env is the real production config
cd /opt/expense-prod && docker compose -p expense-prod -f docker-compose.prod.yml up -d
```

**Demo data.** Seed the sandbox with `SEED_DEMO=1` if you want demo
users/receipts to click around with — **never** in production (see the
footgun at the top of this doc and section 7 below).

## 7. Seed base data

```bash
docker compose -f docker-compose.prod.yml exec web npx tsx prisma/seed.ts
```

This runs `seedBaseData()` in `prisma/seed.ts`, which idempotently
upserts the `homeCurrency` app setting (defaults to `USD`) and the Sage
dimensions from `prisma/dimensions-seed-data.ts` — a single generic
default entity (`Default` / `DEFAULT`), no departments. It's safe to
re-run. It does **not** create any categories — a fresh install starts
with zero.

**Never set `SEED_DEMO=1` in production** — it additionally creates
demo users, demo categories, and demo receipts (`seedDemoData()`),
which is only appropriate for local/demo environments.

## 8. Admin bootstrap

`ADMIN_EMAILS` (comma-separated) grants the `ADMIN` role automatically
to those addresses the first time an account is provisioned for them —
via any configured sign-in provider, or via the email+password
first-admin bootstrap if that's your only provider (see
[../auth.md](../auth.md) §4). Once an admin has signed in, finish setup
in the admin UI. See [Configuration](../configuration.md)
for the full picture of the first-boot state and both ways to
provision it — one-off edits in the admin UI, or in bulk via
**Admin → Configuration**'s JSON bundle / categories-CSV export and
import (also how a deployment prepared ahead of time for a specific
client loads its private, not-committed `config.json`). At minimum:

- Provision categories (Admin → Categories, or import the CSV/bundle).
- Provision real entities/departments (Admin → Sage dimensions, or
  import the bundle) — the seeded `Default` entity is a placeholder;
  add your real entities and flip which one is the default before
  receipts start piling up against it.
- Configure managers (who approves whose reports).
- Register QC (Quebec) status where applicable.
- Assign each user's department in Admin → Users.

## 9. Upgrades

Build and ship the new version the same way as a first deploy (section
4):

```bash
docker buildx build --platform linux/amd64 -t expense:<version> --load .
docker save expense:<version> | gzip | ssh <server> 'gunzip | docker load'
```

On the server:

```bash
docker tag expense:<version> expense:latest
docker compose -f docker-compose.prod.yml up -d web worker
```

Migrations run automatically as part of `web`'s startup.

**Rollback:** retag the previous image as `expense:latest` and
`up -d` again:

```bash
docker tag expense:<previous-version> expense:latest
docker compose -f docker-compose.prod.yml up -d web worker
```

Caution: if the upgrade you're rolling back included a schema
migration, `prisma migrate deploy` does not reverse migrations — a
rollback across a migration boundary requires restoring the
pre-upgrade backup (section 10), not just retagging the image.

Deployments upgrading from a pre-Plan-7 `.env` must add
`BRANDING_OVERRIDES_DIR=/data/branding-overrides` to it — without that
key the app falls back to its own default path instead of the compose
`branding-overrides` volume mount, so portal-uploaded branding assets
(logo, favicon, login background, email logo) are written to the
container's local filesystem and silently lost the next time the
container is recreated.

**Upgrading to this image (Plan 17) — one-time volume ownership fix.**
Every image before this one ran the `web`/`worker` containers as root
(no `USER` directive); this image runs them as a fixed non-root user
(uid/gid 1001) so a Chromium renderer-level exploit (see the Plan-17
report) can't run as root. A brand-new deploy needs no action — the
image pre-creates its data mount points already owned by uid 1001, and
Docker copies that ownership into a freshly-created named volume
automatically. An **existing** deploy's `receipts`/`banking`/`archives`/
`branding-overrides` volumes were populated by the old root-running
containers and are still root-owned — the new non-root process can't
write to them until you fix ownership once, after pulling/loading the
new image but before restarting `web`/`worker`:

```bash
docker compose -f docker-compose.prod.yml run --rm --user root web \
  chown -R 1001:1001 /data/receipts /data/banking /data/archives /data/branding-overrides
docker compose -f docker-compose.prod.yml up -d web worker
```

(Adapt the path list if your compose file mounts these volumes under
different container paths.) The `backup` service is a separate image
(`deploy/backup`) with its own user — it's untouched by this change and
does not need the same treatment. If `BRANDING_HOST_DIR` points at a
host directory with restrictive permissions, confirm uid 1001 inside the
container can still read it (it's mounted read-only, so no ownership
change is needed there — only read access).

## 10. Backups & restore drill

Backups are written nightly at **03:17 UTC** by the `backup` service
(`deploy/backup/crontab`: `17 3 * * * /backup.sh`) as
age-encrypted `pg_dump` output, into the `backups` volume at
`/backups/expense-<timestamp>.sql.age`. `deploy/backup/backup.sh` runs
under `set -euo pipefail` and deletes any partial file and exits
nonzero if `pg_dump` or `age` fails, so a corrupt backup is never left
in rotation; retention is controlled by `BACKUP_KEEP` (default 30).

Copy a backup off the server:

```bash
docker compose -f docker-compose.prod.yml cp backup:/backups/<file> .
```

**Quarterly restore drill** — never run `scripts/restore-backup.sh`
against the live production stack for a drill; it works by dropping and
recreating the `expense` database in whatever `docker-compose.prod.yml`
is in your current directory. Instead:

1. Stand up an isolated scratch stack (a spare host/VM, or at minimum a
   separate `docker-compose.prod.yml` + fresh volumes on a non-prod
   host) with its own `postgres` service.
2. Copy a recent backup file to that scratch host (as above).
3. Retrieve `backup-key.txt` from the password manager temporarily —
   never store it persistently on any server.
4. From the scratch stack's directory, run:

   ```bash
   ./scripts/restore-backup.sh <backup.sql.age> <path-to-backup-key.txt>
   ```

   Type `restore` when prompted to confirm the drop/recreate. The
   script decrypts with `age -d -i <identity>` and pipes the dump into
   `psql`, then reminds you to restart the stack:

   ```bash
   docker compose -f docker-compose.prod.yml restart web worker
   ```

5. Spot-check the restored data, then tear down the scratch stack and
   delete the local copy of `backup-key.txt`.

Rule: the age **private** key lives only in the company password
manager — it must never be copied onto the server, since a compromised
server would otherwise be able to decrypt its own backups.

**Yearly archive bundles** (Finance → Archives, `/finance/archives`) are a
separate thing from the nightly `pg_dump` backups above: each is an
immutable, versioned zip (reports/receipts/audit-log/ITC CSVs + receipt
images + a SHA-256 manifest) built on demand by the `build-archive`
worker job and written to the `archives` volume at
`/data/archives/expense-archive-<year>-v<version>.zip`. They are **not**
covered by the automatic nightly backup rotation, so after generating a
year's bundle in the UI, copy it off-server yourself the same way you'd
copy a `pg_dump` backup (`docker compose -f docker-compose.prod.yml cp
web:/data/archives/<file> .`) and retain it for **at least 6 years**
(the CRA's record-retention minimum for expense/tax records). Bundles are
point-in-time snapshots — reports marked paid after generation are not
reflected in an existing bundle; generate a new version (v2, v3, …)
right before handing a year to auditors so payment status is current.


## 11. Operations quick reference

Logs:

```bash
docker compose -f docker-compose.prod.yml logs -f web worker
```

Restart a service:

```bash
docker compose -f docker-compose.prod.yml restart web worker
```

Queue health: the worker processes the receipt/email pipeline via
BullMQ against Redis — tail its logs for job failures or a growing
backlog:

```bash
docker compose -f docker-compose.prod.yml logs -f worker
```

Disk usage of the named volumes (`pgdata`, `redisdata`, `receipts`,
`banking`, `backups`):

```bash
docker system df -v
```

or inspect one volume directly:

```bash
docker run --rm -v expense_pgdata:/data alpine du -sh /data
```

(volume names are prefixed with the compose project name — typically
the directory name, `expense`, if you deployed into `/opt/expense`; run
`docker volume ls` to confirm the exact names on your host.)
