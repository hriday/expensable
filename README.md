# Expensable

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/hriday/expensable/actions/workflows/ci.yml/badge.svg)](https://github.com/hriday/expensable/actions/workflows/ci.yml)

**Open-source, self-hosted corporate expense management** — receipt scanning, approvals, and accounting export, that you run on your own infrastructure.

🌐 **[expensable.ca](https://expensable.ca)** — overview, screenshots, and a live demo.

> Status: pre-release / public beta. Interfaces and setup are still settling.

## What it does

- **AI receipt capture** — snap or forward a receipt; it extracts merchant, date, amounts, tax, and currency, and suggests a GL category.
- **Multi-currency** — foreign receipts convert to your home currency with the rate recorded.
- **Approvals** — configurable rules: auto-approve small reports, single approval, or dual (two-person) approval, with escalation.
- **Accounting export** — export approved reports for your accounting system (Sage Intacct today; more targets planned).
- **Intake everywhere** — web upload, email-to-inbox, and SMS.
- **Bring your own config** — a fresh install ships with no company data. Import your GL categories, entities, departments, tax settings, and approval rules from a JSON bundle (or categories from CSV) via **Admin → Configuration**. See [`docs/configuration.md`](docs/configuration.md).

## Quick start

Requires **Node.js 22**, **Postgres 16**, **Redis 7** (Docker Compose provides these for local dev).

```bash
cp .env.example .env          # then set a real AUTH_SECRET (openssl rand -base64 32)
docker compose -f docker-compose.dev.yml up -d   # postgres + redis
npm ci --legacy-peer-deps
npx prisma migrate deploy      # creates the schema + one default entity
npm run dev
```

Then sign in, open **Admin → Configuration**, and import your organization's config. Deployment guides (Docker, reverse-proxy, backups, integrations) live in [`docs/deploy/`](docs/deploy/).

## Tech

Next.js 15 (App Router) · Prisma / Postgres · BullMQ / Redis · Auth.js · Tailwind.

## Demo

A hosted demo is coming soon at **[expensable.ca](https://expensable.ca)**.

## License

See [`LICENSE`](LICENSE). The open-source license is being finalized ahead of the public release.

## Contributing

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) for dev setup and how to run the checks. Please open an issue to discuss substantial changes first.

## Security

Found a vulnerability? Please report it privately — see [SECURITY.md](SECURITY.md). Do not open a public issue for security reports.
