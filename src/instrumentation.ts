// Next.js server-boot hook (https://nextjs.org/docs/app/building-your-application/optimizing/instrumentation).
// Runs once when the Node.js server process starts, before it accepts requests. Used here to
// fail fast on a missing/weak AUTH_SECRET, POSTGRES_PASSWORD, DATABASE_URL, or (in production)
// APP_ENCRYPTION_KEY — see src/lib/env.ts (Plan 23 / H1, L13, M5).
//
// Deploy flexibility (Plan 2026-08-23, Task 7): when the queue driver resolves to
// "postgres" (i.e. no REDIS_URL / QUEUE_DRIVER=postgres) and the operator hasn't opted out
// via WORKER_MODE=external, the web process boots an embedded in-process worker here so a
// single `next start` is a complete, no-Redis deploy with no separate worker process
// required. WORKER_MODE=external is for operators who run src/worker.ts as its own process
// (Redis OR Postgres) and don't want the web process doing job work too.
export async function register() {
  // The `if (process.env.NEXT_RUNTIME === "nodejs") { ... }` shape (as opposed to an
  // inverted `!== "nodejs") return;` early-return) is the exact form Next.js's build
  // recognizes to keep this branch's imports out of the edge/middleware bundle - see
  // https://nextjs.org/docs/app/guides/instrumentation#importing-runtime-specific-code.
  // Getting this wrong pulls email-inbound's mailparser/mailauth chain (Node-only: crypto,
  // zlib, stream) into the edge compilation and breaks `next build`.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { assertRequiredEnv } = await import("@/lib/env");
    assertRequiredEnv();
    const { resolvedQueueDriver } = await import("@/lib/queue/index");
    const workerMode = (process.env.WORKER_MODE ?? "embedded").toLowerCase();
    if (resolvedQueueDriver() === "postgres" && workerMode !== "external") {
      const { startEmbeddedWorker } = await import("@/lib/queue/embedded-worker");
      const stop = await startEmbeddedWorker();
      const shutdown = () => { void stop().finally(() => process.exit(0)); };
      process.once("SIGINT", shutdown); process.once("SIGTERM", shutdown);
    }
  }
}
