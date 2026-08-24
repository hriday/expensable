# Contributing to Expensable

Thanks for your interest! Expensable is an open-source, self-hosted expense app.

## Dev setup

Requires **Node.js 22**, **Postgres 16**, and (optionally) **Redis 7**.

```bash
cp .env.example .env          # set a real AUTH_SECRET: openssl rand -base64 32
docker compose -f docker-compose.dev.yml up -d   # postgres + redis
npm ci --legacy-peer-deps
npx prisma generate
npx prisma migrate deploy
npm run dev
```

> The `--legacy-peer-deps` flag is required (a known peer-dependency conflict in the auth stack).

## Running the checks

```bash
npm run lint
npm run build
npm test                                          # unit tests
# DB integration tests reset a throwaway test database, so they require an explicit consent env var:
PRISMA_USER_CONSENT_FOR_DANGEROUS_AI_ACTION="yes, go ahead and reset the test db" npm run test:db
```

All of the above must pass; CI runs the same checks on every PR.

## Pull requests

- Keep PRs focused and small; describe the change and why.
- Add or update tests for behavior changes.
- Never commit secrets or real company data — CI runs a secrets scan and a no-client-data check that will fail the build.
- By contributing you agree your contributions are licensed under the project's MIT license.
