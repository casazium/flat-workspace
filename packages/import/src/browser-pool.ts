import { because } from "./reasons.ts";
import type { ParseJob } from "./types.ts";
import type { JobResult } from "./worker/handler.ts";
import { WorkerPool, type PoolOptions, type Spawn } from "./workers.ts";

/**
 * A browser's parser workers. A browser can't cap a worker's memory, so only the deadline and the worker's death are
 * backstops here; the browser size profile (import-check plan, section 3) keeps inputs small enough instead.
 */

/** The part of a Web Worker the pool uses; tests pass a fake. */
export type WebWorkerLike = {
  postMessage(job: ParseJob): void;
  terminate(): void;
  onmessage: ((event: { data: JobResult }) => void) | null;
  onerror: ((event: { message?: string; preventDefault?: () => void }) => void) | null;
};

export const browserSpawn =
  (create: () => WebWorkerLike): Spawn =>
  (done, fail) => {
    const worker = create();
    worker.onmessage = (event) => done(event.data);
    worker.onerror = (event) => {
      // Handled here: the page shows the file as failed, so the browser needn't report it as uncaught.
      event.preventDefault?.();
      fail(because("parse-crashed", { message: event.message ?? "worker error" }));
    };
    return { send: (job) => worker.postMessage(job), stop: () => worker.terminate() };
  };

export class BrowserParsePool extends WorkerPool {
  constructor(create: () => WebWorkerLike, options: PoolOptions = {}) {
    super(browserSpawn(create), { size: 1, ...options });
  }
}
