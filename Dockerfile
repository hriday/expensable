# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --legacy-peer-deps

FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npx prisma generate && npm run build

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
# Plan 17 (email-to-PDF receipt evidence): chromium + fonts-liberation (a metric-compatible
# substitute for the common Windows fonts an email's inline CSS may reference, so rendered
# text doesn't silently fall back to a missing-glyph box) + the minimal recommended shared
# libs headless Chromium needs on Debian (Chromium itself pulls most of these in as
# dependencies already, but they're listed explicitly here since they're exactly what a
# --no-install-recommends install would otherwise skip). CHROMIUM_PATH points
# src/lib/email-pdf.ts at this binary; puppeteer-core drives it without downloading its own
# copy (see package.json - no browser download on `npm install`).
ENV CHROMIUM_PATH=/usr/bin/chromium
RUN apt-get update && apt-get install -y --no-install-recommends \
    openssl dumb-init \
    chromium fonts-liberation \
    libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libxkbcommon0 \
    libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 \
    && rm -rf /var/lib/apt/lists/*
# Plan 17 fix round (Important finding): a non-root runtime user. Without this, the container
# ran as root (no USER directive existed before this) and email-pdf.ts's --no-sandbox branch
# fired unconditionally in production - a Chromium renderer-level exploit (a font/codec/parser
# bug, needing NO JavaScript at all - orthogonal to setJavaScriptEnabled(false) and the
# request-interception abort, both of which only stop JS execution and network fetches, not a
# memory-safety bug in the renderer itself) would then run as root, unconstrained by anything
# at the container boundary. Fixed UID/GID (not an auto-assigned one) so bind-mounted/named-
# volume ownership is stable and predictable across image rebuilds.
RUN groupadd -g 1001 app && useradd -u 1001 -g app -m -s /usr/sbin/nologin app
WORKDIR /app
COPY --chown=app:app --from=build /app/node_modules ./node_modules
COPY --chown=app:app --from=build /app/.next ./.next
COPY --chown=app:app --from=build /app/prisma ./prisma
COPY --chown=app:app --from=build /app/src ./src
COPY --chown=app:app --from=build /app/branding ./branding
COPY --chown=app:app --from=build /app/package.json /app/next.config.ts /app/tsconfig.json ./
# scripts/ is REQUIRED at runtime, not optional tooling: entrypoint-web.sh runs
# `npx tsx scripts/preflight-env.mjs` as its first boot step (Plan 23 batch 1), and the
# Batch 6 banking migrations (scripts/reencrypt-banking-aad.ts, scripts/encrypt-cheque-images.ts)
# are run by operators via `docker compose exec web npx tsx scripts/...`. Without this copy the
# container fails preflight and never boots.
COPY --chown=app:app --from=build /app/scripts ./scripts
COPY --chown=app:app docker/entrypoint-web.sh /entrypoint-web.sh
RUN chmod +x /entrypoint-web.sh
# Pre-create the runtime data mount points owned by `app`, BEFORE anything ever mounts a
# volume over them - Docker copies a brand-new named volume's initial content (and, crucially,
# ownership) from whatever already exists at that path in the image, so a FRESH deploy's
# receipts/banking/archives/branding-overrides volumes come up already owned by uid 1001 with
# no manual step. This can't retroactively fix a volume that already has data in it from an
# EXISTING deploy's previous (root-running) container - that needs the one-time chown
# documented in docs/deploy/runbook.md's "Upgrading to this image" note.
RUN mkdir -p /data/receipts /data/banking /data/archives /data/branding-overrides && \
    chown -R app:app /data
USER app
EXPOSE 3000
ENTRYPOINT ["dumb-init", "--"]
CMD ["/entrypoint-web.sh"]
