// Next.js server-boot hook (https://nextjs.org/docs/app/building-your-application/optimizing/instrumentation).
// Runs once when the Node.js server process starts, before it accepts requests. Used here to
// fail fast on a missing/weak AUTH_SECRET, POSTGRES_PASSWORD, DATABASE_URL, or (in production)
// APP_ENCRYPTION_KEY — see src/lib/env.ts (Plan 23 / H1, L13, M5).
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { assertRequiredEnv } = await import("@/lib/env");
    assertRequiredEnv();
  }
}
