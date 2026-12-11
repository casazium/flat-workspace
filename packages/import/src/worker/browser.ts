import type { ParseJob } from "../types.ts";
import { handleJob, type JobResult } from "./handler.ts";

/** The browser's parser worker: one job in, one result out, as `bin.ts` is for Node. Typed by hand: the package is typed for Node. */
const scope = globalThis as unknown as { onmessage: ((event: { data: ParseJob }) => void) | null; postMessage(result: JobResult): void };
scope.onmessage = (event) => scope.postMessage(handleJob(event.data));
