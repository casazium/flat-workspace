import { LIMITS } from "./limits.ts";
import { because, type Reason } from "./reasons.ts";
import type { ParseJob } from "./types.ts";
import type { JobResult } from "./worker/handler.ts";

/**
 * A small pool of parser workers (design section 3), on any host. Time limits contain what try/catch can't: a worker
 * past its deadline, or one that dies, is stopped and replaced, and only its file fails. How a worker is made, and
 * what its host can add (Node's memory limit), is the host's `Spawn`.
 */

/** A running worker, as the pool sees it. */
export type Handle = { send(job: ParseJob): void; stop(): void };
/** Makes a worker that calls `done` with each result, or `fail` once if it dies. */
export type Spawn = (done: (result: JobResult) => void, fail: (reason: Reason) => void) => Handle;
export type PoolOptions = { size?: number; deadlineMs?: number };
/** What the importer needs from a pool. */
export type ParseRunner = { run(job: ParseJob): Promise<JobResult>; close(): Promise<void> };

type Task = { job: ParseJob; resolve: (result: JobResult) => void };
type Slot = { handle: Handle; task: Task | null; timer: ReturnType<typeof setTimeout> | null };

export class WorkerPool implements ParseRunner {
  private readonly slots: Slot[] = [];
  private readonly queue: Task[] = [];
  private readonly deadlineMs: number;
  private closed = false;
  /** Workers replaced after a failure. */
  replaced = 0;

  private readonly make: Spawn;

  constructor(make: Spawn, { size = 2, deadlineMs = LIMITS.workerDeadlineMs }: PoolOptions = {}) {
    this.make = make;
    if (!Number.isInteger(size) || size < 1) throw new RangeError("pool size must be a positive integer");
    this.deadlineMs = deadlineMs;
    for (let i = 0; i < size; i++) this.slots.push(this.spawn());
  }

  private spawn(): Slot {
    // The handle is set at once: `make` only keeps the callbacks, which run later.
    const slot = { task: null, timer: null } as Omit<Slot, "handle"> as Slot;
    slot.handle = this.make(
      (result) => this.finish(slot, result),
      (reason) => this.fail(slot, reason),
    );
    return slot;
  }

  private finish(slot: Slot, result: JobResult): void {
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    const task = slot.task;
    slot.task = null;
    task?.resolve(result);
    this.dispatch();
  }

  /** The worker is gone or must go. Replace it, and fail only the file it was working on. */
  private fail(slot: Slot, reason: Reason): void {
    const index = this.slots.indexOf(slot);
    // A worker already replaced, or stopped by close(), which empties the slots first.
    if (index === -1) return;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    const task = slot.task;
    slot.task = null;
    this.replaced++;
    this.slots[index] = this.spawn();
    slot.handle.stop();
    task?.resolve({ ok: false, reason, backstop: true });
    this.dispatch();
  }

  private dispatch(): void {
    for (const slot of this.slots) {
      if (slot.task || this.queue.length === 0) continue;
      const task = this.queue.shift()!;
      slot.task = task;
      slot.timer = setTimeout(() => this.fail(slot, because("parse-timed-out")), this.deadlineMs);
      slot.handle.send(task.job);
    }
  }

  run(job: ParseJob): Promise<JobResult> {
    if (this.closed) return Promise.reject(new Error("pool is closed"));
    return new Promise((resolve) => {
      this.queue.push({ job, resolve });
      this.dispatch();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const slots = [...this.slots];
    this.slots.length = 0;
    for (const slot of slots) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.handle.stop();
    }
  }
}
