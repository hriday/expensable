// Plan 23 batch 3b (Layers B + C): decode HEIC in a bounded, killable child process.
//
// Why a child process (Layer C): heic-decode calls libheif-js's WASM decode SYNCHRONOUSLY, so
// a `Promise.race` timeout cannot preempt a pathological decode — it freezes the whole Node
// event loop until the sync call returns. Running the decode in a fresh, per-decode child gives
// (a) real SIGKILL preemption of a synchronous hang, and (b) a fresh WASM module per decode so a
// crash/abort in libheif cannot poison a module-scope singleton for every later decode in the
// worker. A mismatch-triggered libheif heap overflow is contained to the child (it dies, parent
// rejects the upload).
//
// Why a semaphore (Layer B): the CPU burn is now off the main loop in a child, so a concurrency
// cap of N means at most N cores burning; the bounded queue fails CLOSED when saturated, bounding
// accumulation from a slow flood of pathological files.
//
// Memory note (deliberate): we do NOT pass --max-old-space-size (bounds the V8 JS heap, not WASM
// linear memory — no effect here) nor set ulimit -v/RLIMIT_AS (fights V8's large virtual
// reservations and can break child startup). The memory backstop is the wasm32 4 GiB ceiling +
// this concurrency cap + an operator-set container mem_limit (see deploy notes).

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Semaphore, QueueFullError } from "@/lib/semaphore";

function intEnv(name: string, dflt: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return dflt;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : dflt;
}

const CONCURRENCY = intEnv("HEIC_DECODE_CONCURRENCY", 2);
const QUEUE_MAX = intEnv("HEIC_DECODE_QUEUE_MAX", 8);
const TIMEOUT_MS = intEnv("HEIC_DECODE_TIMEOUT_MS", 10_000);
// Hard cap on child stdout so a runaway child can't stream unbounded bytes back.
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const sem = new Semaphore(CONCURRENCY, QUEUE_MAX);

// Resolve the child script robustly. Next bundles this module into `.next/server/chunks/*` and
// bakes `import.meta.url` to the BUILD-TIME source path (e.g. file:///app/src/lib/heic-decode.ts),
// while the `.mjs` is NOT copied into `.next` — only into `src/`. So we try the import.meta path
// first (correct in dev/tests and in the Docker image, where build cwd == runtime cwd == /app),
// then fall back to `<cwd>/src/lib/heic-decode-child.mjs` (the prod image layout: WORKDIR /app,
// Dockerfile copies src/ to /app/src). heic-convert lives in node_modules, present in the image.
function resolveChildPath(): string {
  const candidates: string[] = [];
  try {
    candidates.push(path.join(path.dirname(fileURLToPath(import.meta.url)), "heic-decode-child.mjs"));
  } catch {
    // import.meta.url unavailable/non-file in this runtime — fall through to the cwd candidate.
  }
  candidates.push(path.join(process.cwd(), "src", "lib", "heic-decode-child.mjs"));
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      // ignore and keep trying
    }
  }
  return candidates[candidates.length - 1]; // best-effort default (prod image layout)
}

const CHILD = resolveChildPath();
// Invoked via process.execPath (the running node binary).

export { QueueFullError };

export function heicDecodeToJpeg(bytes: Buffer): Promise<Buffer> {
  return sem.run(() => runChild(bytes));
}

function runChild(bytes: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD], { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let outLen = 0;
    let errText = "";
    let settled = false;
    const done = (fn: () => void) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        fn();
      }
    };

    const timer = setTimeout(() => {
      done(() => {
        child.kill("SIGKILL");
        reject(new Error("HEIC decode timed out"));
      });
    }, TIMEOUT_MS);
    timer.unref?.();

    child.stdout.on("data", (c: Buffer) => {
      outLen += c.length;
      if (outLen > MAX_OUTPUT_BYTES) {
        done(() => {
          child.kill("SIGKILL");
          reject(new Error("HEIC decode output too large"));
        });
        return;
      }
      out.push(c);
    });
    child.stderr.on("data", (c: Buffer) => {
      errText += c.toString("utf8");
    });
    child.on("error", (e) => done(() => reject(e)));
    // Defensive: an EIO/stream 'error' on the child's pipes would otherwise surface as an
    // unhandled error and crash the worker. Route it through the single-settle done() path and
    // SIGKILL the child so it can't be left un-reaped (mirrors the timeout/output-cap paths).
    const onStreamError = (e: Error) =>
      done(() => {
        child.kill("SIGKILL");
        reject(e);
      });
    child.stdout.on("error", onStreamError);
    child.stderr.on("error", onStreamError);
    child.on("close", (code, signal) =>
      done(() => {
        if (code === 0) resolve(Buffer.concat(out));
        else reject(new Error(`HEIC decode failed (code=${code} signal=${signal}): ${errText.slice(0, 500)}`));
      })
    );

    child.stdin.on("error", () => {}); // ignore EPIPE if the child died early
    child.stdin.end(bytes);
  });
}
