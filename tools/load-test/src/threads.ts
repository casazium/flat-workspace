import { Worker } from "node:worker_threads";
import type { Answer, Ask } from "./crowd.ts";
import type { Thread } from "./steps.ts";

/** Real threads, each with its own share of the people, so that one processor of this computer isn't the limit. */
export function workers(n: number, site: string, file = new URL("./thread/bin.ts", import.meta.url)): { threads: Thread[]; end: () => Promise<void> } {
  // Seeds far enough apart that no two people do the same things.
  const list = Array.from({ length: n }, (_, i) => new Worker(file, { workerData: { site, seed: 1 + i * 1_000_000 } }));
  return { threads: list.map(threadOf), end: async () => void (await Promise.all(list.map((worker) => worker.terminate()))) };
}

/** Asks are answered in the order they're put. Once the thread has broken or stopped, even between asks, every ask fails. */
function threadOf(worker: Worker): Thread {
  let broken: Error | null = null;
  const asked: Array<{ resolve: (said: Answer | null) => void; reject: (error: Error) => void }> = [];
  const breaks = (error: Error) => {
    broken ??= error;
    for (const { reject } of asked.splice(0)) reject(broken);
  };
  worker.on("message", (said: Answer | null) => asked.shift()?.resolve(said));
  worker.on("error", breaks);
  worker.on("exit", (code) => breaks(new Error(`a thread stopped with ${code}`)));
  return (ask: Ask) =>
    new Promise((resolve, reject) => {
      if (broken !== null) return reject(broken);
      asked.push({ resolve, reject });
      worker.postMessage(ask);
    });
}
