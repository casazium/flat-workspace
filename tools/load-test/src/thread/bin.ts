import { parentPort, workerData } from "node:worker_threads";
import { answerer, Crowd, type Ask, type CrowdOptions } from "../crowd.ts";

const answer = answerer(new Crowd(workerData as CrowdOptions));
// One at a time, in order: each ask gets one answer.
parentPort!.on("message", (ask: Ask) => void answer(ask).then((said) => parentPort!.postMessage(said)));
