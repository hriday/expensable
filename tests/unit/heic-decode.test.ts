import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

import { Semaphore, QueueFullError } from "@/lib/semaphore";

// --- Part B: the bounded async semaphore -------------------------------------------------
describe("Semaphore", () => {
  it("limit=2: two run() calls proceed concurrently; a 3rd waits until one releases", async () => {
    const sem = new Semaphore(2, 8);
    const started: number[] = [];
    const releases: Array<() => void> = [];
    const gate = () => new Promise<void>((r) => releases.push(r));

    const flush = () => new Promise((r) => setTimeout(r, 0));

    const p1 = sem.run(async () => { started.push(1); await gate(); });
    const p2 = sem.run(async () => { started.push(2); await gate(); });
    const p3 = sem.run(async () => { started.push(3); await gate(); });

    await flush();
    // Only the first two entered fn; the third is queued.
    expect(started).toEqual([1, 2]);

    releases[0]();       // free slot for the third
    await flush();
    expect(started).toEqual([1, 2, 3]);

    releases[1]();
    releases[2]();
    await Promise.all([p1, p2, p3]);
  });

  it("limit=1, maxQueue=1: one active + one queued => a 3rd acquire() throws QueueFullError", async () => {
    const sem = new Semaphore(1, 1);
    await sem.acquire();                 // active
    const queued = sem.acquire();        // queued (fills the single queue slot)
    await expect(sem.acquire()).rejects.toBeInstanceOf(QueueFullError);
    // drain
    sem.release();
    await queued;
    sem.release();
  });

  it("releases the slot even when fn rejects (a subsequent acquire succeeds)", async () => {
    const sem = new Semaphore(1, 1);
    await expect(sem.run(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    // If release didn't run in finally, this would hang/queue-full.
    await expect(sem.run(async () => "ok")).resolves.toBe("ok");
  });

  it("FIFO: queued waiters resume in order", async () => {
    const sem = new Semaphore(1, 8);
    const order: number[] = [];
    await sem.acquire();                 // hold the only slot

    const mk = (n: number) => sem.run(async () => { order.push(n); });
    const a = mk(1), b = mk(2), c = mk(3);

    sem.release();                       // release the initial hold -> waiter 1 runs, etc.
    await Promise.all([a, b, c]);
    expect(order).toEqual([1, 2, 3]);
  });

  it("Low-1: hands the held slot straight to a waiter so a fresh acquire in the same tick can't exceed limit", async () => {
    // Reproduces the active>limit micro-race: with the OLD release() (decrement, then wake a
    // waiter whose active++ runs a microtask later), a fresh acquire slipping in between the
    // decrement and the woken continuation sees a false-free slot and both run => peak 2.
    const sem = new Semaphore(1, 100);
    let live = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const racer = () =>
      sem.run(async () => {
        live++;
        peak = Math.max(peak, live);
        await new Promise<void>((r) => gates.push(r));
        live--;
      });

    await sem.acquire(); // manual hold: the single slot is taken
    const b = racer(); //    B queues behind the hold
    sem.release(); //        hand the held slot directly to B (no net decrement)
    const c = racer(); //    fresh acquire in the SAME tick: must NOT see a false-free slot
    await Promise.resolve();
    await Promise.resolve();
    expect(peak).toBe(1); // OLD handoff would let both B and C run => peak 2

    // drain sequentially (B finishes -> hands slot to C -> C finishes)
    const flush = () => new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < 5 && (gates.length || live > 0); i++) {
      while (gates.length) gates.shift()!();
      await flush();
    }
    await Promise.all([b, c]);
    expect(peak).toBe(1);
  });

  it("N concurrent run()s with limit=2 never exceed 2 in-flight simultaneously", async () => {
    const sem = new Semaphore(2, 100);
    let inFlight = 0;
    let peak = 0;
    const jobs = Array.from({ length: 20 }, () =>
      sem.run(async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
      })
    );
    await Promise.all(jobs);
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBe(2);
  });
});

// --- Part C: heicDecodeToJpeg (killable child), spawn mocked --------------------------------
// A controllable fake child process. spawn() returns one of these; the test drives its events.
class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  kill = vi.fn();
}

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

// Import the module fresh each time so env-derived module constants (CONCURRENCY etc.) are
// re-read. Returns the module's exports.
async function loadModule() {
  vi.resetModules();
  return await import("@/lib/heic-decode");
}

beforeEach(() => {
  spawnMock.mockReset();
  vi.unstubAllEnvs();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("heicDecodeToJpeg (Layer C child process)", () => {
  it("happy path: child emits stdout bytes then close(0) => resolves those bytes", async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const { heicDecodeToJpeg } = await loadModule();

    const p = heicDecodeToJpeg(Buffer.from("heic-input"));
    await Promise.resolve();
    child.stdout.emit("data", Buffer.from([0xff, 0xd8, 0x01]));
    child.stdout.emit("data", Buffer.from([0x02, 0x03]));
    child.emit("close", 0, null);

    const out = await p;
    expect(Array.from(out)).toEqual([0xff, 0xd8, 0x01, 0x02, 0x03]);
    expect(child.stdin.end).toHaveBeenCalledOnce();
    // stdin was fed the input bytes.
    expect(Buffer.isBuffer(child.stdin.end.mock.calls[0][0])).toBe(true);
  });

  it("non-zero exit => rejects, message includes stderr text", async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const { heicDecodeToJpeg } = await loadModule();

    const p = heicDecodeToJpeg(Buffer.from("x"));
    await Promise.resolve();
    child.stderr.emit("data", Buffer.from("libheif abort()"));
    child.emit("close", 1, null);

    await expect(p).rejects.toThrow(/libheif abort\(\)/);
  });

  it("timeout: child never closes => kill('SIGKILL') and reject /timed out/", async () => {
    vi.useFakeTimers();
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    vi.stubEnv("HEIC_DECODE_TIMEOUT_MS", "5000");
    const { heicDecodeToJpeg } = await loadModule();

    const p = heicDecodeToJpeg(Buffer.from("x"));
    const assertion = expect(p).rejects.toThrow(/timed out/);
    await vi.advanceTimersByTimeAsync(5001);
    await assertion;
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("output over MAX_OUTPUT_BYTES => kill('SIGKILL') + reject /too large/", async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const { heicDecodeToJpeg } = await loadModule();

    const p = heicDecodeToJpeg(Buffer.from("x"));
    await Promise.resolve();
    // 64 MiB + 1 byte in one chunk.
    child.stdout.emit("data", Buffer.alloc(64 * 1024 * 1024 + 1));

    await expect(p).rejects.toThrow(/too large/);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("child 'error' event => rejects with that error", async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const { heicDecodeToJpeg } = await loadModule();

    const p = heicDecodeToJpeg(Buffer.from("x"));
    await Promise.resolve();
    child.emit("error", new Error("spawn ENOENT"));
    await expect(p).rejects.toThrow(/spawn ENOENT/);
  });

  it("Low-3: stdout 'error' event => kill('SIGKILL') + reject, single-settle", async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const { heicDecodeToJpeg } = await loadModule();

    const p = heicDecodeToJpeg(Buffer.from("x"));
    await Promise.resolve();
    child.stdout.emit("error", new Error("EIO on stdout"));
    await expect(p).rejects.toThrow(/EIO on stdout/);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    // Single-settle: a later close must not double-settle (would throw if it did).
    child.emit("close", 0, null);
  });

  it("Low-3: stderr 'error' event => kill('SIGKILL') + reject", async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    const { heicDecodeToJpeg } = await loadModule();

    const p = heicDecodeToJpeg(Buffer.from("x"));
    await Promise.resolve();
    child.stderr.emit("error", new Error("EIO on stderr"));
    await expect(p).rejects.toThrow(/EIO on stderr/);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("concurrency=1: a second decode does not spawn a second child until the first closes", async () => {
    const first = new FakeChild();
    const second = new FakeChild();
    spawnMock.mockReturnValueOnce(first).mockReturnValueOnce(second);
    vi.stubEnv("HEIC_DECODE_CONCURRENCY", "1");
    vi.stubEnv("HEIC_DECODE_QUEUE_MAX", "8");
    const { heicDecodeToJpeg } = await loadModule();

    const p1 = heicDecodeToJpeg(Buffer.from("a"));
    const p2 = heicDecodeToJpeg(Buffer.from("b"));
    await Promise.resolve();
    await Promise.resolve();
    expect(spawnMock).toHaveBeenCalledTimes(1); // second is queued behind the semaphore

    first.stdout.emit("data", Buffer.from([0xff, 0xd8]));
    first.emit("close", 0, null);
    await p1;
    await Promise.resolve();
    await Promise.resolve();
    expect(spawnMock).toHaveBeenCalledTimes(2); // now the second child spawns

    second.stdout.emit("data", Buffer.from([0xff, 0xd8]));
    second.emit("close", 0, null);
    await p2;
  });
});

// --- Real end-to-end integration (NOT mocked): actually spawns a child + libheif ----------
const FIXTURE = path.join(__dirname, "..", "fixtures", "receipts", "real-tiny.heic");
const hasFixture = fs.existsSync(FIXTURE);

describe("heicDecodeToJpeg real child decode", () => {
  (hasFixture ? it : it.skip)("decodes a real HEIC fixture to a JPEG (SOI 0xFFD8) via a spawned child", async () => {
    // Unmock child_process so the module spawns a REAL node child running libheif.
    vi.doUnmock("node:child_process");
    vi.resetModules();
    vi.unstubAllEnvs();
    const { heicDecodeToJpeg } = await import("@/lib/heic-decode");
    const bytes = fs.readFileSync(FIXTURE);
    const jpeg = await heicDecodeToJpeg(bytes);
    expect(jpeg.length).toBeGreaterThan(2);
    expect(jpeg[0]).toBe(0xff);
    expect(jpeg[1]).toBe(0xd8);
    vi.doMock("node:child_process", () => ({ spawn: spawnMock }));
  }, 30_000);
});
