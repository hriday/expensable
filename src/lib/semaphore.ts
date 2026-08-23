// Plan 23 batch 3b (Layer B): a minimal FIFO async semaphore with a bounded wait queue.
// Used to cap concurrent HEIC decode children (each child burns a CPU core in WASM), so a
// flood of pathological uploads can pin at most `limit` cores rather than one-per-request.
// The queue is bounded and `acquire` fails CLOSED (throws) when the queue is full, so we shed
// load deterministically instead of growing an unbounded backlog of pending decodes.

export class QueueFullError extends Error {
  constructor(msg = "decode queue is full") {
    super(msg);
    this.name = "QueueFullError";
  }
}

export class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];
  constructor(private readonly limit: number, private readonly maxQueue: number) {}

  /** Acquire a slot. Throws QueueFullError immediately if the wait queue is full. */
  async acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return;
    }
    if (this.waiters.length >= this.maxQueue) throw new QueueFullError();
    // Queued: release() hands us its slot DIRECTLY, with the count still held on our behalf, so
    // we must NOT increment `active` on resume. Only the synchronous fast-path above increments.
    // (Incrementing here would double-count the handed-off slot and momentarily push the live
    // in-flight count to limit+1 if a fresh acquire slipped in before this continuation ran.)
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      // Hand the slot straight to the next waiter WITHOUT net-decrementing `active`: the count
      // this release would have dropped is exactly the count the woken acquire would have added,
      // so we keep it held and transfer ownership. This closes the active>limit micro-race where
      // a fresh acquire() between a decrement and the woken waiter's resume saw a false-free slot.
      next();
    } else {
      this.active--;
    }
  }

  /** run() = acquire + fn + release-in-finally. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}
