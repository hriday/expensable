# Expensable

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/hriday/expensable/actions/workflows/ci.yml/badge.svg)](https://github.com/hriday/expensable/actions/workflows/ci.yml)

**Snap a receipt — it files itself.** Expensable is an open-source, self-hosted expense app: it reads the receipt, walks it through approvals, and exports a clean batch to your accounting system. You run it on your own server; there's no per-seat SaaS bill.

🌐 **[expensable.ca](https://expensable.ca)** — overview and screenshots (a live demo is coming soon)

![Expensable reads a receipt and fills in the merchant, date, currency, total, category and tax automatically.](docs/assets/receipt-screenshot.png)

> **Status:** public beta. It's tested and in real use, but interfaces are still settling — pin a commit if you deploy it.

## What it does

- **Reads receipts for you** — snap or forward one; it extracts the merchant, date, amounts, tax, and currency and suggests a category.
- **Handles multiple currencies** — foreign receipts convert to your home currency, with the rate recorded.
- **Routes approvals** — auto-approve small reports, single sign-off, or two-person approval, with escalation.
- **Exports to your books** — a clean batch for your accounting system: Sage Intacct out of the box, a configurable CSV engine with QuickBooks/Xero/NetSuite presets, and **live API sync to QuickBooks Online, Xero, Sage Intacct, and NetSuite** that posts approved reports straight into your ledger as bills — no CSV import.
- **Takes receipts from anywhere** — web upload, email-to-inbox, or SMS.

A fresh install ships with **no company data** — you import your own categories, entities, and approval rules from **Admin → Configuration**.

## Try it locally

You need **Node.js 22** and **Postgres 16**. Redis is **optional** — without it, background jobs run on a Postgres-backed queue.

Fastest path — the install script checks your Node/Postgres versions, writes a `.env` with a generated secret, and runs the migrations for you (point `DATABASE_URL` at a running Postgres 16 first, e.g. via the `docker compose` line below):

```bash
git clone https://github.com/hriday/expensable && cd expensable
docker compose -f docker-compose.dev.yml up -d    # postgres (+ redis) for local dev
./scripts/install.sh
npm run dev                                        # → http://localhost:3000
```

Or set it up by hand:

```bash
git clone https://github.com/hriday/expensable && cd expensable
cp .env.example .env                              # then set AUTH_SECRET: openssl rand -base64 32
docker compose -f docker-compose.dev.yml up -d    # postgres (+ redis) for local dev
npm ci --legacy-peer-deps
npx prisma generate && npx prisma migrate deploy
npm run dev                                        # → http://localhost:3000
```

Sign in, open **Admin → Configuration**, and import your setup. That's it.

## Deploying it

Run it however you like — Expensable doesn't insist on a stack:

- **Docker Compose** — the batteries-included path.
- **Bare metal / systemd** — Node + Postgres on a VM, no Docker, no Redis. See [`docs/deploy/bare-metal.md`](docs/deploy/bare-metal.md).
- **One-click PaaS** — blueprints for Render, Railway, and Fly are in the repo.

Deployment, reverse-proxy, backup, and integration guides live in [`docs/deploy/`](docs/deploy/). Configuration is documented in [`docs/configuration.md`](docs/configuration.md).

## Built with

Next.js 15 (App Router) · Prisma / Postgres · BullMQ (Redis-optional) · Auth.js · Tailwind.

## License · Contributing · Security

- Released under the [MIT License](LICENSE).
- Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Please open an issue to discuss substantial changes first.
- Found a vulnerability? Report it privately via [SECURITY.md](SECURITY.md) — not a public issue.
