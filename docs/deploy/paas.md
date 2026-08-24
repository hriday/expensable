# PaaS one-click deploy (Render / Railway / Fly — no Redis)

This is the fastest path to a running instance: point a PaaS at this repo,
let it provision a managed Postgres, fill in a couple of generated
secrets, and it builds and boots. It exists alongside the [Docker Compose
runbook](./runbook.md) and the [bare-metal / systemd path](./bare-metal.md)
for operators who'd rather not run their own server or container host at
all.

## The shared shape

All three blueprints in this repo (`render.yaml`, `railway.json`,
`fly.toml`) provision the same thing:

- **One web process** — `next build` then `next start` (`npm run build` /
  `npm start`), same image/app the other deploy paths run.
- **One managed Postgres** — the platform's own managed database add-on,
  wired to the app via `DATABASE_URL`.
- **No Redis, no separate worker process.** With `REDIS_URL` unset,
  `QUEUE_DRIVER=auto` resolves the job queue (receipt scan, email send, FX
  rate fetch, mailbox polling) to the Postgres-backed driver, and
  `WORKER_MODE=embedded` (the default) runs it in-process inside the same
  web service. There's nothing to provision for the queue beyond the
  Postgres database you already have — see
  [bare-metal.md](./bare-metal.md#4-single-process-vs-a-separate-worker)
  for how the driver selection works.
- **Migrations run on every release**, not by hand — each blueprint's
  build or release step runs `npx prisma migrate deploy` before the new
  version takes traffic.
- **A generated `AUTH_SECRET`** (Render) or one you set yourself (Fly,
  Railway) via `openssl rand -base64 32` — `src/lib/env.ts` refuses to
  boot with an empty, too-short (< 32 chars), or literal `changeme` value.

Two things all three platforms also need that a first read of "just
Postgres + AUTH_SECRET" might miss, because `next start` sets
`NODE_ENV=production` automatically and the app's boot validation
(`src/lib/env.ts`) requires more in production than in dev:

- **`APP_ENCRYPTION_KEY`** — must base64-decode to exactly 32 bytes
  (`openssl rand -base64 32` again). Encrypts banking data at rest.
- **`POSTGRES_PASSWORD`** — must be a non-empty, non-`changeme` value.
  On the Docker Compose path this variable also feeds the connection
  string; on a PaaS it isn't used for that (the platform injects
  `DATABASE_URL` directly) — it only needs to be *set* to satisfy this
  boot check. See [bare-metal.md §3](./bare-metal.md#3-configure-env) for
  the same requirement on that path.
- **`APP_URL`** (or `AUTH_URL`) + **`AUTH_TRUST_HOST=true`** — your
  public HTTPS URL and a flag telling Auth.js to trust the platform's
  TLS-terminating proxy in front of the app. Required for auth callback
  URLs, email links, and the CSRF origin check to work at all. See
  [docs/architecture.md](../architecture.md)'s reverse-proxy note.

None of `QUEUE_DRIVER`, `WORKER_MODE`, `AUTH_TRUST_HOST` are strictly
required beyond their defaults/behavior described above — they're set
explicitly in each blueprint so the no-Redis shape and the proxy-trust
behavior are visible in the file, not implicit.

Once the app is up, finish setup the same way the other deploy paths do:
configure whichever sign-in provider(s) you want (Microsoft, Google,
OIDC, and/or email+password — see [../auth.md](../auth.md) for the full
matrix), an admin login (`ADMIN_EMAILS` in the environment), and
whichever of the [SMTP2Go](./setup-smtp2go.md), [Twilio](./setup-twilio.md),
and [email-in](./setup-email-in.md) integrations you want, then walk the
[smoke checklist](./smoke-checklist.md) end to end — including its
no-Redis boot step, which is exactly what these three platforms exercise.
Bulk data provisioning (categories, GL dimensions, config bundles) is
covered in [../configuration.md](../configuration.md).

---

## Render

Blueprint file: [`render.yaml`](../../render.yaml).

1. In the Render dashboard, **New → Blueprint**, point it at this repo/fork.
   Render reads `render.yaml` and proposes a `web` service plus an
   `expensable-db` Postgres database (`databases:` in the same file) — no
   Redis resource is declared, none gets created.
2. Render auto-generates `AUTH_SECRET`, `APP_ENCRYPTION_KEY`, and
   `POSTGRES_PASSWORD` (`generateValue: true` in the blueprint — each is a
   random base64-encoded 256-bit value, which satisfies both the
   `AUTH_SECRET` length check and `APP_ENCRYPTION_KEY`'s exact-32-byte
   requirement) and wires `DATABASE_URL` to the new database's connection
   string automatically (`fromDatabase`). You don't type any of these in.
3. Apply the blueprint. Render runs the `buildCommand` (`npm ci
   --legacy-peer-deps && npm run build && npx prisma migrate deploy` — the
   migration runs as part of the build, before the new version is
   promoted) and then `startCommand` (`npm start`).
4. **One manual step:** once the service has a URL (the assigned
   `*.onrender.com` hostname, or your custom domain), open the service's
   **Environment** tab and set `APP_URL` to that URL — it's declared
   `sync: false` in the blueprint precisely because Render can't know it
   in advance. Save, which triggers a redeploy.
5. Visit `/login`, sign in with an address in `ADMIN_EMAILS` (set that
   var too, if you haven't), and run the [smoke checklist](./smoke-checklist.md).

## Fly.io

Config file: [`fly.toml`](../../fly.toml).

1. `fly launch --no-deploy` (or `fly apps create expensable`) against this
   repo — Fly builds from the repo's own `Dockerfile` (the empty `[build]`
   section in `fly.toml` means "build the Dockerfile here," no buildpack
   involved).
2. Create a Postgres cluster and attach it, which sets `DATABASE_URL` as a
   secret automatically:
   ```bash
   fly postgres create --name expensable-db --region yyz
   fly postgres attach expensable-db --app expensable
   ```
3. Set the remaining secrets by hand (never in `fly.toml`, which is
   committed to the repo):
   ```bash
   fly secrets set AUTH_SECRET=$(openssl rand -base64 32) --app expensable
   fly secrets set APP_ENCRYPTION_KEY=$(openssl rand -base64 32) --app expensable
   fly secrets set POSTGRES_PASSWORD=$(openssl rand -base64 32) --app expensable
   ```
4. `fly deploy`. The `[deploy].release_command` runs `npx prisma migrate
   deploy` as a one-off machine before the new version takes traffic; the
   Dockerfile's own entrypoint (`docker/entrypoint-web.sh`) also runs the
   same migration on every boot, so this is a safe no-op belt-and-suspenders
   check, not a second real migration.
5. `fly.toml`'s `[env]` sets `QUEUE_DRIVER=auto` / `WORKER_MODE=embedded`
   (no Redis) and `APP_URL=https://expensable.fly.dev` (Fly's default
   hostname for an app named `expensable`) — if you attach a custom
   domain, update `APP_URL` in `fly.toml` (or override with `fly secrets
   set APP_URL=...`) to match and redeploy.
6. Visit `/login` and run the [smoke checklist](./smoke-checklist.md).

## Railway

Config file: [`railway.json`](../../railway.json).

1. **New Project → Deploy from GitHub repo**, point it at this repo/fork.
   Railway reads `railway.json`: `build.builder: NIXPACKS` with
   `buildCommand: npm ci --legacy-peer-deps && npm run build`, and
   `deploy.startCommand: npx prisma migrate deploy && npm start` (the
   migration runs immediately before the app boots on every deploy).
   *(Railway's newer default builder is Railpack; `NIXPACKS` is still
   supported and is what's pinned here — see the note in the task-10
   report if you'd rather track the new default.)*
2. **Add a Postgres plugin** to the project (**New → Database →
   PostgreSQL**). Railway injects `DATABASE_URL` into the app service's
   environment automatically — no Redis plugin is added, and this
   blueprint declares no Redis-related config.
3. In the app service's **Variables** tab, set:
   - `AUTH_SECRET` — `openssl rand -base64 32`
   - `APP_ENCRYPTION_KEY` — `openssl rand -base64 32`
   - `POSTGRES_PASSWORD` — any non-empty, non-`changeme` value (e.g.
     `openssl rand -base64 32` again; Railway's own Postgres plugin
     doesn't use this var, it's just satisfying the app's boot check)
   - `QUEUE_DRIVER=auto`, `WORKER_MODE=embedded` (optional — these match
     the defaults, set for clarity)
   - `AUTH_TRUST_HOST=true`
   - `APP_URL` — the Railway-assigned `*.up.railway.app` domain (visible
     once the service has deployed once) or your custom domain
4. Deploy. Visit `/login` and run the [smoke checklist](./smoke-checklist.md).

`railway.json` intentionally carries no `envVars`/`variables` section —
Railway's config-as-code schema doesn't manage environment variables
there; they're set via the dashboard or `railway variables` CLI as above.
