import { parentPort, workerData } from "node:worker_threads";
import { answerer, Crowd, type Answer, type Ask, type CrowdOptions } from "../crowd.ts";

const answer = answerer(new Crowd(workerData as CrowdOptions));
let last: Promise<Answer | null> = Promise.resolve(null);
// One at a time, in order: each ask gets one answer. One that fails ends the thread, which fails the ask.
parentPort!.on("message", (ask: Ask) => void (last = last.then(() => answer(ask))).then((said) => parentPort!.postMessage(said)));
