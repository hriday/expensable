#!/usr/bin/env node
// Standalone preflight check run by docker/entrypoint-web.sh BEFORE `next start`, so a
// misconfigured container (weak/placeholder AUTH_SECRET, empty POSTGRES_PASSWORD, etc.)
// fails the deploy immediately instead of booting a working-but-forgeable app (Plan 23 / H1).
// Reuses the single source of truth in src/lib/env.ts rather than duplicating the checks.
import { assertRequiredEnv } from "../src/lib/env.ts";

try {
  assertRequiredEnv();
  console.log("[preflight-env] environment OK");
} catch (err) {
  console.error(`[preflight-env] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
}
