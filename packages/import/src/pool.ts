import { Worker } from "node:worker_threads";
import { LIMITS } from "./limits.ts";
import { because, type Reason } from "./reasons.ts";
import type { ParseJob } from "./types.ts";
import type { JobResult } from "./worker/handler.ts";

/**
 * A small pool of parser workers (design section 3). Memory and time limits contain what try/catch can't:
 * a worker that runs out of memory or past its deadline is terminated and replaced, and only its file fails.
 */

export type PoolOptions = { size?: number; deadlineMs?: number; memoryMb?: number };

type Task = { job: ParseJob; resolve: (result: JobResult) => void };
type Slot = { worker: Worker; task: Task | null; timer: ReturnType<typeof setTimeout> | null };

const WORKER_URL = new URL("./worker/bin.ts", import.meta.url);

export class ParsePool {
  private readonly slots: Slot[] = [];
  private readonly queue: Task[] = [];
  private readonly deadlineMs: number;
  private readonly memoryMb: number;
  private closed = false;
  /** Workers replaced after a failure. */
  replaced = 0;

  constructor({ size = 2, deadlineMs = LIMITS.workerDeadlineMs, memoryMb = LIMITS.workerMemoryMb }: PoolOptions = {}) {
    if (!Number.isInteger(size) || size < 1) throw new RangeError("pool size must be a positive integer");
    this.deadlineMs = deadlineMs;
    this.memoryMb = memoryMb;
    for (let i = 0; i < size; i++) this.slots.push(this.spawn());
  }

  private spawn(): Slot {
    const worker = new Worker(WORKER_URL, { resourceLimits: { maxOldGenerationSizeMb: this.memoryMb, stackSizeMb: LIMITS.workerStackMb } });
    const slot: Slot = { worker, task: null, timer: null };
    worker.on("message", (result: JobResult) => this.finish(slot, result));
    worker.on("error", (error: Error & { code?: string }) => {
      const reason = error.code === "ERR_WORKER_OUT_OF_MEMORY" ? because("parse-out-of-memory") : because("parse-crashed", { message: error.message });
      this.fail(slot, reason);
    });
    worker.on("exit", () => this.fail(slot, because("parse-exited")));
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
    if (index === -1) return;
    if (slot.timer) clearTimeout(slot.timer);
    slot.timer = null;
    const task = slot.task;
    slot.task = null;
    if (this.closed) {
      this.slots.splice(index, 1);
    } else {
      this.replaced++;
      this.slots[index] = this.spawn();
    }
    void slot.worker.terminate();
    task?.resolve({ ok: false, reason, backstop: true });
    this.dispatch();
  }

  private dispatch(): void {
    for (const slot of this.slots) {
      if (slot.task || this.queue.length === 0) continue;
      const task = this.queue.shift()!;
      slot.task = task;
      slot.timer = setTimeout(() => this.fail(slot, because("parse-timed-out")), this.deadlineMs);
      slot.worker.postMessage(task.job);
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
    for (const slot of slots) if (slot.timer) clearTimeout(slot.timer);
    await Promise.all(slots.map((slot) => slot.worker.terminate()));
  }
}
