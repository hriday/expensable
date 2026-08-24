import type { QueueDriver } from "./driver";
import { BullMqDriver } from "./bullmq-driver";
import { PgDriver } from "./pg-driver";

let resolved: "redis" | "postgres" | null = null;
let instance: QueueDriver | null = null;

export function resolvedQueueDriver(): "redis" | "postgres" {
  if (resolved) return resolved;
  const mode = (process.env.QUEUE_DRIVER ?? "auto").toLowerCase();
  if (mode === "redis") resolved = "redis";
  else if (mode === "postgres") resolved = "postgres";
  else resolved = process.env.REDIS_URL ? "redis" : "postgres";
  console.log(`[queue] driver=${resolved}`);
  return resolved;
}

export function selectDriver(): QueueDriver {
  if (!instance) instance = resolvedQueueDriver() === "redis" ? new BullMqDriver() : new PgDriver();
  return instance;
}

export function resetDriverForTest(): void { resolved = null; instance = null; }
