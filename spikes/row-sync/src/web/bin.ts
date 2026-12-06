import { PowerSyncDatabase, WASQLiteVFS } from "@powersync/web";
import { reopenRun, spin, syncRun, type Clock } from "./bench.ts";
import { pageConnector } from "./connector.ts";
import { parseParams } from "./params.ts";
import { WebSchema } from "./schema.ts";

// The bench page's entry point (index.html). The runner (src/bench/browser/bin.ts) opens it with a query string,
// waits for body[data-state] to be "ready" or "error", and reads window.benchResult.
const clock: Clock = { now: () => performance.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) };
const violations: string[] = [];
document.addEventListener("securitypolicyviolation", (event) => violations.push(`${event.effectiveDirective} blocked ${event.blockedURI}`));
const finish = (state: "ready" | "error", result: unknown) => {
  (window as unknown as { benchResult: unknown }).benchResult = { result, violations };
  document.body.dataset["state"] = state;
};

try {
  const params = parseParams(location.search);
  if (params.mode === "spin") {
    const page = spin(params.iterations, () => performance.now());
    const worker = new Worker(new URL("./spin-worker.ts", import.meta.url), { type: "module" });
    const inWorker = await new Promise<unknown>((resolve) => {
      worker.onmessage = (event) => resolve(event.data);
      worker.postMessage(params.iterations);
    });
    worker.terminate();
    finish("ready", { pageMs: page.ms, worker: inWorker });
  } else {
    const db = new PowerSyncDatabase({
      schema: WebSchema,
      // Without a worker, sync can't run in the shared worker either, so multi-tab mode is off; otherwise the SDK's default.
      database: { dbFilename: `${params.db}.sqlite`, vfs: params.vfs as WASQLiteVFS, useWebWorker: params.worker, ...(params.worker ? {} : { enableMultiTabs: false }) },
    });
    const result =
      params.mode === "sync"
        ? await syncRun(db, pageConnector({ origin: location.origin, token: params.token }), {
            queryRuns: params.queryRuns,
            writeId: params.writeId,
            timeoutMs: 120_000,
            clock,
          })
        : await reopenRun(db, clock);
    await db.disconnect();
    await db.close();
    finish("ready", result);
  }
} catch (error) {
  finish("error", error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ""}` : JSON.stringify(error) ?? String(error));
}
