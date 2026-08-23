# Security hardening (Plan 23) — operator deploy notes

This release closes a full red-team pass (1 Critical, 9 High, 11 Medium, plus
Lows). Most fixes are code-only and need nothing from you. The items below are
the ones that **do** require operator action — read this before deploying.

Do these in order. None of them can be skipped without leaving a fix inert.

## 1. Rotate secrets (required, minutes)

- **`AUTH_SECRET`** — prior templates shipped `AUTH_SECRET=changeme`. Sessions are
  JWTs signed with it, so any deploy that ever ran with the placeholder (or a
  `<32`-char value) had forgeable ADMIN sessions. Generate a fresh secret and set
  it in the prod `.env`:
  `openssl rand -base64 32`. **Rotating it invalidates all existing sessions —
  every user signs in again once (O365 SSO, so it's one click).**
- **`POSTGRES_PASSWORD`** — if it was ever `changeme`, rotate it too (update it in
  the DB and in `DATABASE_URL`).
- **Sandbox age backup keypair (L12)** — the age *private* key was reachable in the
  Docker build context on the sandbox (the `.dockerignore` gap is fixed this
  release). Rotate the sandbox age keypair: generate a new pair, point backups at
  the new **public** key, and keep the **old private key in the password manager**
  so existing encrypted backups stay decryptable. The private key lives ONLY in
  the password manager — never on a server or in a working directory.

Boot now enforces this: the container refuses to start (preflight `exit 1`, and
`src/worker.ts` throws) if `AUTH_SECRET` is empty/`changeme`/`<32` chars, or — in
production — if `POSTGRES_PASSWORD` or `APP_ENCRYPTION_KEY` is missing/invalid.

## 2. Set the app origin (required — now boot-enforced)

The new CSRF origin check (M9) derives the app's own origin from **`APP_URL`**
(falling back to `AUTH_URL`) and rejects any mutating request whose `Origin`
doesn't match. In production, boot now fails loudly if neither is a valid absolute
URL — so ensure `APP_URL` (or `AUTH_URL`) is set to the exact public HTTPS origin,
e.g. `https://expenses.example.com`. (`AUTH_URL` was already required for sign-in.)

## 3. Banking data migrations (required — run once, after deploying the code)

Batch 6 encrypts banking fields with a per-row AAD binding and encrypts void-cheque
images at rest. The new code is **deploy-first, migrate-after**: it reads both
legacy (unbound / plaintext) and new (bound / encrypted) data, so nothing breaks
before you run the scripts. But the AAD relocation protection is only fully in
effect **after** the re-encrypt script runs — treat both as **mandatory**, not
optional.

Precondition: `APP_ENCRYPTION_KEY` set (the same key the app uses). **Take a DB
snapshot AND a banking-volume snapshot first.**

1. Deploy the release (read-fallback + decrypt-on-read go live; nothing breaks yet).
2. Bind existing banking rows to their AAD:
   `APP_ENCRYPTION_KEY=… DATABASE_URL=… npx tsx scripts/reencrypt-banking-aad.ts`
   Rollback: restore the DB snapshot.
3. Encrypt existing cheque images at rest:
   `APP_ENCRYPTION_KEY=… BANKING_DIR=/data/banking npx tsx scripts/encrypt-cheque-images.ts`
   Rollback: restore individual files from the volume snapshot.

Both scripts are idempotent, independent of each other, safe to re-run, and never
run automatically. Order matters only in that the code deploy precedes both.

## 4. Enable authenticated alternate-address intake (required if you use it)

The inbound-email trust fixes (Batch 2) pin the mail server's
`Authentication-Results` authserv-id. Set **`INBOUND_AUTHSERV_ID`** to your mail
platform's authserv-id (the host that stamps `Authentication-Results` on delivered
mail). It is **fail-closed**: until it's set, alternate-sender receipts on the O365
poller are rejected (tenant-primary senders are unaffected).

## 5. nginx / proxy (required)

- **HSTS** at the TLS layer — see runbook obligation 7 (added this release):
  `add_header Strict-Transport-Security "max-age=63072000; includeSubDomains; preload" always;`
  plus the http→https redirect that makes it meaningful. The app also emits HSTS +
  CSP/X-Frame-Options/nosniff/Referrer-Policy from `next.config.ts`.
- **`limit_req` on `/api/auth`** (recommended) — the app deliberately does not run an
  IP-based brute-force limiter on the auth routes (Edge/ioredis incompatibility;
  O365 SSO makes credential-stuffing low-risk). Cover it at nginx.

## 6. Container memory limit (recommended)

HEIC decoding now runs in a bounded, killable child process; the concurrency cap
(`HEIC_DECODE_CONCURRENCY`, default 2) is the primary memory backstop. Set a
`mem_limit` on **both** the `web` and `worker` services (roughly the cap × the
per-decode peak) so a pathological image can't pressure the host. The optional
`HEIC_DECODE_*` tunables are documented in `.env.production.example`.

## 7. CSP — verified locally; recommended staging click-through

The Content-Security-Policy was **verified locally against a production build**
(`next start`): the app loads and hydrates with **zero console CSP violations**, and
a static scan of the built bundles found **no** `eval`/`new Function`, **no** web
workers, and **no** external resource origins — every script/style/image/font/fetch
is `'self'`, `data:`, or inline (recharts renders SVG; the only `blob:` use is the
Sage CSV download via `<a download>`, which CSP permits). The policy uses
`'unsafe-inline'` for script/style with no nonce, which the Next 15 runtime needs.

Residual risk is low. Only the unauthenticated shell could be exercised locally (no
SSO); as a final confirmation, on staging log in with real SSO and click through the
authenticated pages (finance dashboard/charts, report editor, Sage export) confirming
the browser console shows no functionality-breaking CSP violations before prod.

---

### Deferred / documented residuals (no action, recorded for awareness)
- Full DKIM `h=` signed-header-set enforcement is not implemented (bounded by the
  stale-Date window + replay dedupe).
- The rate-limit `INCR`-then-`EXPIRE` is non-atomic (a narrow window can leave a
  TTL-less key); to be replaced with a `SET NX`/Lua cleanup pass.
- HEIC per-child cgroup memory cap is not attempted (relies on the wasm32 ceiling +
  the concurrency cap + the container `mem_limit` in step 6).
