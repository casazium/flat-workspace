import type { ImportHost } from "./importer.ts";
import { handleJob } from "./worker/handler.ts";

/**
 * Parses in the calling thread, one file at a time, with no deadline or memory cap: for tests in environments that
 * can't start the real workers (a DOM test environment replaces the URL a Node worker needs). Never for real imports,
 * where a parser stuck on one file must not take the page down with it.
 */
export const inlineHost: ImportHost = {
  pool: () => {
    let closed = false;
    return {
      run: async (job) => {
        if (closed) throw new Error("pool is closed");
        return handleJob(job);
      },
      close: async () => {
        closed = true;
      },
    };
  },
};
