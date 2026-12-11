import { Worker } from "node:worker_threads";
import { LIMITS } from "./limits.ts";
import { because } from "./reasons.ts";
import type { JobResult } from "./worker/handler.ts";
import { WorkerPool, type PoolOptions, type Spawn } from "./workers.ts";

/** Node's parser workers: worker threads with a memory and stack limit, so a runaway parse fails one file. */

const WORKER_URL = new URL("./worker/bin.ts", import.meta.url);

export const nodeSpawn =
  (memoryMb: number): Spawn =>
  (done, fail) => {
    const worker = new Worker(WORKER_URL, { resourceLimits: { maxOldGenerationSizeMb: memoryMb, stackSizeMb: LIMITS.workerStackMb } });
    worker.on("message", (result: JobResult) => done(result));
    worker.on("error", (error: Error & { code?: string }) => fail(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? because("parse-out-of-memory") : because("parse-crashed", { message: error.message })));
    worker.on("exit", () => fail(because("parse-exited")));
    return { send: (job) => worker.postMessage(job), stop: () => void worker.terminate() };
  };

export class ParsePool extends WorkerPool {
  constructor({ memoryMb = LIMITS.workerMemoryMb, ...options }: PoolOptions & { memoryMb?: number } = {}) {
    super(nodeSpawn(memoryMb), options);
  }
}
