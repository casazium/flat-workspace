import { Worker } from "node:worker_threads";
import { buildArchive, type BuildJob, type Built, type Progress } from "./archive.ts";
import { ExportProblem } from "./jobs.ts";

/**
 * Where an export's ZIP is written: in a worker thread with a memory limit, so computing a large database's formulas or
 * writing a long page holds up nobody else's requests, and an export too big for the limit fails alone. Stopping it
 * ends the thread.
 */
export type BuildHost = (job: BuildJob, options: { report: (progress: Progress) => void; signal: AbortSignal }) => Promise<Built>;

export type WorkerMessage = { progress: Progress } | { built: Built } | { failed: string };

export const WORKER_MEMORY_MB = 1024;
export const TOO_BIG = "This export needs more memory than the server gives one. Ask whoever runs the server for help with it.";
const WORKER_URL = new URL("./worker/bin.ts", import.meta.url);

export const workerHost =
  ({ memoryMb = WORKER_MEMORY_MB, url = WORKER_URL }: { memoryMb?: number; url?: URL } = {}): BuildHost =>
  (job, { report, signal }) =>
    new Promise<Built>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason as Error);
      // No environment: the thread needs none of the server's secrets.
      const worker = new Worker(url, { workerData: job, env: {}, resourceLimits: { maxOldGenerationSizeMb: memoryMb, stackSizeMb: 8 } });
      const stop = () => {
        void worker.terminate();
        settle(() => reject(signal.reason as Error));
      };
      let settled = false;
      const settle = (how: () => void) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", stop);
        how();
      };
      signal.addEventListener("abort", stop);
      worker.on("message", (message: WorkerMessage) => {
        if ("progress" in message) return report(message.progress);
        if ("built" in message) return settle(() => resolve(message.built));
        settle(() => reject(new Error(message.failed)));
      });
      worker.on("error", (error: Error & { code?: string }) => settle(() => reject(error.code === "ERR_WORKER_OUT_OF_MEMORY" ? new ExportProblem(TOO_BIG) : error)));
      worker.on("exit", (code) => settle(() => reject(new Error(`the export's worker stopped (${code})`))));
    });

/** In this thread, for tests and for `admin export`, which is a process of its own. */
export const inlineBuild: BuildHost = async (job, { report, signal }) => {
  const built = await buildArchive(job, (progress) => {
    signal.throwIfAborted();
    report(progress);
  });
  return built;
};
