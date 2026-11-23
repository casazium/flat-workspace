import { parentPort } from "node:worker_threads";
import { handleJob } from "./handler.ts";

parentPort!.on("message", (job) => parentPort!.postMessage(handleJob(job)));
