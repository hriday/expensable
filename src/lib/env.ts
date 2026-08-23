// Boot-time environment validation (Plan 23 / H1, L13, M5). Called from src/instrumentation.ts
// (Next.js server boot), src/worker.ts (BullMQ worker boot), and scripts/preflight-env.mjs
// (a standalone check the Docker entrypoint runs before `next start`, so a misconfigured
// container fails fast instead of booting with a forgeable/weak auth secret).
//
// Keep this dependency-free (no Prisma/Next imports) so it can run under plain node via the
// preflight script without pulling in the rest of the app.

const PLACEHOLDER_SECRETS = new Set(["changeme"]);
const MIN_AUTH_SECRET_LENGTH = 32;

export function assertRequiredEnv(env: NodeJS.ProcessEnv = process.env): void {
  const errors: string[] = [];

  const authSecret = env.AUTH_SECRET ?? "";
  if (!authSecret) {
    errors.push("AUTH_SECRET is empty — set a random secret (openssl rand -base64 32)");
  } else if (PLACEHOLDER_SECRETS.has(authSecret)) {
    errors.push("AUTH_SECRET is still the template placeholder value — generate a real secret (openssl rand -base64 32)");
  } else if (authSecret.length < MIN_AUTH_SECRET_LENGTH) {
    errors.push(`AUTH_SECRET is too short (${authSecret.length} chars, need >= ${MIN_AUTH_SECRET_LENGTH})`);
  }

  const databaseUrl = env.DATABASE_URL ?? "";
  if (!databaseUrl) {
    errors.push("DATABASE_URL is empty");
  }

  const isProduction = env.NODE_ENV === "production";

  // POSTGRES_PASSWORD only feeds docker-compose.prod.yml's postgres service + the app's
  // DATABASE_URL — it's a compose-prod concern. Local/dev setups (and docker-compose.dev.yml)
  // connect via DATABASE_URL's inline credentials and have no POSTGRES_PASSWORD var at all, so
  // requiring it unconditionally broke `npm run dev`/`npm run worker:dev` for every developer.
  // DATABASE_URL above is the universal invariant; this is production-only.
  if (isProduction) {
    const postgresPassword = env.POSTGRES_PASSWORD ?? "";
    if (!postgresPassword) {
      errors.push("POSTGRES_PASSWORD is empty");
    } else if (PLACEHOLDER_SECRETS.has(postgresPassword)) {
      errors.push("POSTGRES_PASSWORD is still the template placeholder value");
    }

    const keyB64 = env.APP_ENCRYPTION_KEY ?? "";
    if (!keyB64) {
      errors.push("APP_ENCRYPTION_KEY is empty (required in production)");
    } else {
      let keyBytes: Buffer;
      try {
        keyBytes = Buffer.from(keyB64, "base64");
      } catch {
        keyBytes = Buffer.alloc(0);
      }
      if (keyBytes.length !== 32) {
        errors.push("APP_ENCRYPTION_KEY must decode to 32 bytes (base64-encoded, e.g. openssl rand -base64 32)");
      }
    }

    // M9 (CSRF origin check, Plan 23 batch 7): assertSameOrigin derives the app's own origin
    // from APP_URL (falling back to AUTH_URL) and compares it to every mutating request's
    // Origin header. If neither is a valid absolute URL in production, that comparison can't
    // be made and EVERY mutating request fails closed with a 403 — a silent, site-wide
    // breakage. Make it a loud boot failure instead. (Only checked in production: local dev
    // hits same-origin http://localhost, which the origin helper handles without this var.)
    const appOrigin = env.APP_URL || env.AUTH_URL || "";
    if (!appOrigin) {
      errors.push("APP_URL (or AUTH_URL) is empty — required in production so the CSRF origin check knows the app's own origin");
    } else {
      try {
        new URL(appOrigin);
      } catch {
        errors.push("APP_URL (or AUTH_URL) is not a valid absolute URL (e.g. https://expenses.example.com)");
      }
    }
  }

  // M5: NODE_ENV is runtime-flippable via .env (docker-compose sources it from env_file,
  // not the image's baked ENV), so an operator mistake (NODE_ENV=development left in a
  // prod .env) is exactly the scenario that lets AUTH_DEV_BYPASS=1 activate the passwordless
  // dev sign-in on a production deploy. Hard-fail on the combination rather than trusting
  // isDevBypassEnabled()'s own NODE_ENV check alone — either NODE_ENV is (still, correctly)
  // "production", or AUTH_URL already looks like a real https deploy, either of which means
  // this is not a local dev environment.
  const looksLikeProdDeploy = isProduction || (env.AUTH_URL ?? "").startsWith("https:");
  if (env.AUTH_DEV_BYPASS === "1" && looksLikeProdDeploy) {
    errors.push(
      "AUTH_DEV_BYPASS=1 while NODE_ENV=production or AUTH_URL is https — the passwordless dev sign-in must never be enabled on a production deploy"
    );
  }

  const qd = (env.QUEUE_DRIVER ?? "auto").toLowerCase();
  if (!["auto", "redis", "postgres"].includes(qd)) {
    errors.push(`QUEUE_DRIVER must be auto|redis|postgres (got "${qd}")`);
  }
  if (qd === "redis" && !env.REDIS_URL) {
    errors.push("QUEUE_DRIVER=redis requires REDIS_URL");
  }

  const wm = (env.WORKER_MODE ?? "embedded").toLowerCase();
  if (!["embedded", "external"].includes(wm)) {
    errors.push(`WORKER_MODE must be embedded|external (got "${wm}")`);
  }

  if (errors.length > 0) {
    throw new Error(`Environment validation failed:\n- ${errors.join("\n- ")}`);
  }
}
