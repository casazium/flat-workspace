import { Worker } from "node:worker_threads";
import type { Answer, Ask } from "./crowd.ts";
import type { Thread } from "./steps.ts";

/** Real threads, each with its own share of the people, so that one processor of this computer isn't the limit. */
export function workers(n: number, site: string, file = new URL("./thread/bin.ts", import.meta.url)): { threads: Thread[]; end: () => Promise<void> } {
  // Seeds far enough apart that no two people do the same things.
  const list = Array.from({ length: n }, (_, i) => new Worker(file, { workerData: { site, seed: 1 + i * 1_000_000 } }));
  const threads = list.map(
    (worker): Thread =>
      (ask: Ask) =>
        new Promise((resolve, reject) => {
          const off = () => (worker.off("message", onMessage), worker.off("error", onError), worker.off("exit", onExit));
          const onMessage = (said: Answer | null) => (off(), resolve(said));
          const onError = (error: Error) => (off(), reject(error));
          const onExit = (code: number) => (off(), reject(new Error(`a thread stopped with ${code}`)));
          worker.on("message", onMessage);
          worker.on("error", onError);
          worker.on("exit", onExit);
          worker.postMessage(ask);
        }),
  );
  return { threads, end: async () => void (await Promise.all(list.map((worker) => worker.terminate()))) };
}
