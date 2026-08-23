# Scaling, backups, and disaster recovery

Operator guide for three questions: how to put this application behind a
load balancer and scale it, exactly how the backups work (and what they
do NOT cover), and how to recover from a catastrophic failure. Every
statement here is checked against the shipped code and compose files —
paths reference the repo so you can re-verify after upgrades.

## Quick reference

| Question | Answer |
|---|---|
| Can I run multiple `web` containers? | Yes — the web tier is stateless (JWT cookie sessions). Shared volumes required (§1.2). |
| Can I run multiple `worker` containers? | **No — run exactly one** (§1.3). |
| Can I run multiple Postgres/Redis? | Out of scope of this stack — single node each, scale vertically (§1.4). |
| What does the nightly backup contain? | The Postgres database only (§2). |
| What is NOT in the backup? | Receipt/cheque images, archive bundles, branding files — and the backups sit on the same host (§2.2). Fix with §2.3. |
| RPO (how much can we lose)? | DB: ≤24h. File volumes: whatever cadence you set up in §2.3 — until then, unbounded. |
| RTO (how long to recover)? | ~1–2 hours with images + secrets + off-host copies at hand (§3). |
| What must live in the password manager? | The `.env` file's secrets — above all `APP_ENCRYPTION_KEY`, the age backup private key, `AUTH_SECRET`, `POSTGRES_PASSWORD` (§3.1). |

## 1. Load balancing and scaling

### 1.1 What the load balancer sees

The stack serves plain HTTP on `WEB_BIND` (default `127.0.0.1:3000`).
Your proxy/LB terminates TLS and forwards to it — the full proxy
contract (headers, body size, response-header buffers) is runbook §2 and
applies unchanged whether one origin or many sit behind the LB.

### 1.2 The web tier is stateless — replicate freely

Sessions are Auth.js **JWT cookies**: any web replica sharing the same
`AUTH_SECRET` (and `AUTH_URL`/`APP_URL`) can validate any user's cookie.
There is no server-side session store, so:

- **No sticky sessions needed.** Round-robin is fine.
- Scale on one host by adding replicas on distinct binds (e.g. a second
  `web` service on `127.0.0.1:3001`) and listing both as LB upstreams.

The constraint is **shared disk, not state**: `web` and `worker` mount
the `receipts`, `banking`, and `archives` volumes
(`docker-compose.prod.yml`). Every web replica must see the *same*
volumes — trivially true on one host. Spreading web replicas across
**multiple hosts** requires moving those three volumes to shared storage
(NFS or equivalent) first; nothing in the app needs changing, but do not
attempt multi-host until that is in place, or uploads will land on one
host and 404 on the other.

Realistic sizing note: this is an internal expense tool. A single web
container on a modest VM handles hundreds of users; the LB conversation
is usually about availability, not throughput (see architecture.md §3's
capacity subsection).

### 1.3 The worker: exactly one container

Run **one** worker container. Two are not safe by default:

- `poll-inbox` (O365 mailbox intake) is pinned to concurrency 1 *within*
  a worker (`workerConcurrency()` in `src/lib/queue.ts` — the comment
  there explains why), but a second worker container is a second
  consumer of the same queue, restoring the overlapping-poll condition
  that pinning exists to prevent. The `InboundEmail` dedupe row is a
  backstop, not a license — overlap can still double-create receipts in
  its documented crash window.
- Every other queue (scan, FX, email, notifications, archive builds) is
  safe to consume from multiple workers, so if scan throughput ever
  matters (it won't at this scale — scans are seconds each, volume is
  tiny), the supported shape is: one full worker + additional workers
  with `EMAIL_POLL_ENABLED=false` so only one process ever runs the
  poller. Do not do this preemptively.

### 1.4 Postgres and Redis: single-node by design

Both are single containers with local volumes. Scale vertically (CPU/RAM
on the host); at this application's write volume (a receipt scan is a
handful of rows) Postgres on a small VM is years of headroom. If the
company later mandates managed HA databases, `DATABASE_URL`/`REDIS_URL`
point anywhere — the app has no assumption beyond a reachable
Postgres 16+ and Redis; migrating is a dump/restore plus an `.env` edit.
Redis contents are transient queue state: losing Redis loses only
not-yet-processed jobs (a missed poll cycle re-polls; a lost scan job is
re-enqueued by re-uploading), so Redis is deliberately excluded from
backup/DR planning.

## 2. How the backups work

### 2.1 Mechanics (as shipped)

The `backup` sidecar (`deploy/backup/`) runs cron inside its container:

- **When:** nightly at **03:17 UTC** (`deploy/backup/crontab`).
- **What:** `pg_dump` of the `expense` database, piped straight into
  `age -r $BACKUP_AGE_RECIPIENT` — encrypted with the operator's age
  **public** key before it ever touches disk. Written to the `backups`
  volume as `expense-<UTC timestamp>.sql.age`.
- **Integrity:** `set -euo pipefail` plus an explicit failure branch — a
  failed dump deletes its partial file and exits nonzero, so a corrupt
  "successful-looking" backup can never enter the rotation. Success and
  failure both log to the container's stdout (`docker compose logs backup`).
- **Retention:** newest **30** files kept (`BACKUP_KEEP` to change).
- **Force one now:**
  `docker compose -f docker-compose.prod.yml exec backup /backup.sh`

The dump contains every table: users, reports, receipts' *metadata*,
audit log, settings, dimensions, and the banking records — the banking
account numbers are AES-256-GCM ciphertext in the database, so the
backup stays useless without `APP_ENCRYPTION_KEY` even after age
decryption. That is defense in depth, and also a warning: **losing
`APP_ENCRYPTION_KEY` makes banking data unrecoverable in every backup
ever taken.**

### 2.2 What the nightly backup does NOT cover — read this

Two gaps, both of which matter in a real disaster:

1. **File volumes are not backed up.** `receipts` (every receipt image),
   `banking` (cheque images), `archives` (built audit bundles), and
   `branding-overrides` exist only on the host. After a total host loss,
   a DB restore brings back every expense *record* — with every receipt
   *image* behind it gone. For CRA audit purposes the images are the
   evidence; treat them as seriously as the database.
2. **Backups live on the same host they protect.** The `backups` volume
   is local. Disk failure or a destroyed VM takes the database *and* all
   30 backups with it.

### 2.3 Required operator addition: off-host copies

Run this from any second machine (office Mac, another VM, a NAS) that
can SSH to the server — **pull**, so the app server holds no credentials
to the backup destination:

```bash
# Nightly (cron on the second machine): pull the encrypted DB backups.
rsync -az --delete <server>:/var/lib/docker/volumes/<project>_backups/_data/ \
  ~/expense-dr/backups/

# Weekly (or nightly — they're small): the file volumes.
for v in receipts banking archives branding-overrides; do
  rsync -az <server>:/var/lib/docker/volumes/<project>_${v}/_data/ \
    ~/expense-dr/${v}/
done
```

`<project>` is the compose project name = the deploy directory name
(`em` on the sandbox → `em_backups`; confirm with `docker volume ls` on
the server). If direct volume-path access is blocked, the tar-through-
docker equivalent works from the server side:
`docker run --rm -v <project>_receipts:/src -v /tmp:/out alpine tar czf /out/receipts.tgz -C /src .`
— then pull the tarball. The DB backups are age-encrypted at rest;
receipt images are not, so the destination for the file volumes must
itself be an encrypted disk (same standard the server met in runbook §3).

Do NOT skip this section. Until it runs, §3's recovery only brings back
records, not evidence, and only if the host disk survived.

### 2.4 Restore drill — quarterly

A backup that has never been restored is a hope, not a backup. Quarterly:
copy the newest `.sql.age` to your Mac, fetch the age private key from
the password manager, and restore into a scratch database (never
production): `scripts/restore-backup.sh` against a throwaway compose
stack, or manually `age -d -i key.txt file.sql.age | head -50` at
minimum to prove the key still decrypts the current rotation. Log the
drill date somewhere finance can see.

## 3. Catastrophic failure recovery

Scenario: the server is unrecoverable (dead disk, destroyed VM, ransomware).

### 3.1 What you need (all of it pre-staged, none of it on the server)

- The **image tarball** (`final/images/expense-v<version>-amd64.tar.gz`)
  and deploy files — kept on your Mac / in `final/`.
- The **`.env` secrets** from the password manager. Non-negotiable ones:
  `APP_ENCRYPTION_KEY` (banking ciphertext — unrecoverable without it),
  `AUTH_SECRET`, `POSTGRES_PASSWORD`, the Azure client secret, API keys.
- The **age private key** (password manager — it is never on any server).
- The **off-host copies** from §2.3: newest `.sql.age` + file volumes.

### 3.2 Recovery sequence

1. **Provision** a replacement server per runbook §1–§3 — the
   disk-encryption gate applies to the replacement too.
2. **Load images** (runbook §4) and copy the deploy files; recreate
   `.env` from the password manager. Keep `APP_URL`/`AUTH_URL` identical
   if the domain is unchanged.
3. **DNS/LB:** point the public domain's proxy at the new host's
   `WEB_BIND`. (If the public IP changed: update the DNS A record; the
   Azure app registration and Twilio webhook are URL-based and need no
   change while the domain is unchanged.)
4. **Start Postgres only:**
   `docker compose -f docker-compose.prod.yml up -d postgres`
5. **Restore the database:**
   `scripts/restore-backup.sh <newest>.sql.age <age-private-key-file>`
   (it drops/recreates the `expense` DB, decrypts, and replays the dump;
   it asks you to type `restore`). Shred the private-key file from disk
   afterward — it lives only in the password manager.
6. **Restore the file volumes** before first start of web/worker:
   ```bash
   for v in receipts banking archives branding-overrides; do
     docker run --rm -v <project>_${v}:/dst -v ~/expense-dr/${v}:/src:ro \
       alpine sh -c "cp -a /src/. /dst/"
   done
   ```
7. **Start everything:** `docker compose -f docker-compose.prod.yml up -d`.
   Boot runs `prisma migrate deploy` — if the backup predates the running
   image's newest migrations they replay now, which is safe (that is the
   normal upgrade path).
8. **Verify:** the full smoke checklist (`docs/deploy/smoke-checklist.md`),
   plus DR-specific checks: open a pre-disaster receipt and confirm its
   image renders (proves the volume restore); finance opens Banking on a
   test user (proves `APP_ENCRYPTION_KEY` is the right key); confirm the
   backup sidecar wrote a fresh file the next morning.

### 3.3 What is lost, honestly

- Database changes since the last nightly dump: up to 24 hours.
- File-volume changes since the last §2.3 pull: receipts uploaded in
  that window must be re-uploaded (their DB rows may exist but render
  broken images — delete and re-upload those receipts).
- In-flight queue jobs (Redis): re-trigger by re-uploading affected
  receipts; the mailbox poller re-polls on its own.

If the loss window matters more than this, shorten it: the backup
sidecar's cron can run hourly (`deploy/backup/crontab`), and §2.3's pull
can follow — the mechanism supports any cadence.
