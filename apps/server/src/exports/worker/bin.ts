import { parentPort, workerData } from "node:worker_threads";
import { buildArchive, type BuildJob } from "../archive.ts";
import type { WorkerMessage } from "../host.ts";

/** One export's ZIP, written in a worker thread (host.ts). */
const say = (message: WorkerMessage) => parentPort!.postMessage(message);
buildArchive(workerData as BuildJob, (progress) => say({ progress })).then(
  (built) => say({ built }),
  (error: unknown) => say({ failed: error instanceof Error ? (error.stack ?? error.message) : String(error) }),
);
