/**
 * Learning of a new version (M1b PR 1; decision 0072). The browser looks for a new service worker only when a page
 * loads, so a tab left open for a week never hears of one. This looks when the app comes to the front and every hour, and
 * says so when a worker of another version has taken over. It never reloads the page.
 *
 * It also answers the worker, which asks every tab which version it runs before it deletes older ones' files (sw.ts).
 */
/** As in offline/sw.ts, which can't be imported here: the worker has to be built as one file. */
export const ASK_VERSION = "fw:version";
export const TIDY = "fw:tidy";
/** Looked for at most this often when the app comes to the front, and at least this often while it's open. */
export const FRONT_MS = 60_000;
export const HOUR_MS = 3_600_000;
/** After the page has loaded, so clearing out older versions' files waits for the work of opening. */
export const TIDY_MS = 15_000;
const ANSWER_MS = 5_000;

type Worker = Pick<ServiceWorker, "postMessage">;
export type WorkerContainer = {
  readonly controller: Worker | null;
  addEventListener(type: "controllerchange" | "message", listener: (event: MessageEvent) => void): void;
  getRegistration(): Promise<{ update(): Promise<unknown> } | undefined>;
  startMessages?(): void;
};

function versionOf(worker: Worker): Promise<string | null> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const done = (version: unknown) => {
      clearTimeout(timer);
      port1.close();
      resolve(typeof version === "string" ? version : null);
    };
    const timer = setTimeout(done, ANSWER_MS, null);
    port1.onmessage = (event) => done(event.data);
    worker.postMessage(ASK_VERSION, [port2]);
  });
}

/** Watches for as long as the page is open. `version` is the page's own; `onNew` hears whether another has taken over. */
export function watchVersions(workers: WorkerContainer, version: string, doc: Pick<Document, "visibilityState" | "addEventListener">, onNew: (ready: boolean) => void, now: () => number = Date.now): void {
  workers.addEventListener("message", (event) => {
    if (event.data === ASK_VERSION) event.ports[0]?.postMessage(version);
  });
  workers.startMessages?.();
  // Only a change of worker counts. A page is often newer than the worker it opens under, until that one is replaced;
  // and the first visit's worker is the page's own version. Both end with a worker of the page's version: no news.
  workers.addEventListener("controllerchange", () => {
    const worker = workers.controller;
    if (worker === null) return;
    void versionOf(worker).then((found) => {
      if (found !== null && workers.controller === worker) onNew(found !== version);
    });
  });
  let looked = now();
  const look = () => {
    looked = now();
    // Offline, or the server is restarting: the next look finds it.
    void workers
      .getRegistration()
      .then((registration) => registration?.update())
      .catch(() => {});
  };
  const tidy = () => workers.controller?.postMessage(TIDY);
  doc.addEventListener("visibilitychange", () => {
    if (doc.visibilityState === "visible" && now() - looked >= FRONT_MS) look();
  });
  setTimeout(tidy, TIDY_MS);
  setInterval(() => {
    look();
    tidy();
  }, HOUR_MS);
}
