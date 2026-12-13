/**
 * The service worker (M1 plan, step 8): the app shell loads offline. It precaches the built files, answers page
 * navigations from the network first and the cached shell when offline, and serves built assets from the cache.
 * It never caches /api or /sync, with one exception: attachments (M4 PR 1; decision 0060). Those are asked of the
 * network first, every time, so access is checked whenever there is a connection; what the server sends is kept, so
 * images on pages kept on this device show offline. A refusal deletes the kept copy, the copies are limited to
 * ATTACHMENT_BUDGET bytes (oldest go first), and the app deletes them all at sign-out and when someone else signs in
 * (attachments/cache.ts). A read-only link's viewer fetches with a token, and those requests aren't kept.
 *
 * A new version takes over at once, while tabs may still run the one before (M1b PR 1; decision 0072). Those tabs keep
 * working: the files of every version a tab still runs are kept, and looked in. Only once every open tab of the app has
 * said which version it runs are the others' files deleted, so a tab that can't answer (asleep, or from before there was
 * an answer) costs some space and never its files.
 */
/**
 * `shell` is the page answered for navigations when offline, and `cache` the prefix of this worker's caches. Both default
 * to the workspace app's; the import check's worker (at /check/, with its own scope) has its own, so neither deletes
 * the other's cache when it activates.
 */
export type Manifest = {
  version: string;
  files: string[];
  shell?: string;
  cache?: string;
  /** Keep older versions' files while a tab runs one (the app); otherwise they go as this version takes over. */
  keep?: boolean;
};
export type Route = "shell" | "asset" | "attachment" | "network";
export const CACHE_PREFIX = "fw-shell-";
export const SHELL = "/";
/** The cache attachments are kept in; attachments/cache.ts names it too, for the app to clear. */
export const ATTACHMENT_CACHE = "fw-attachments";
/** At most this many bytes of attachments are kept. */
export const ATTACHMENT_BUDGET = 200 * 1024 * 1024;
const ATTACHMENT_PATH = /^\/api\/attachments\/a_[A-Za-z0-9_-]{16,64}$/;

/**
 * How to answer a request: from the shell, as a precached asset, as an attachment kept for offline, or untouched.
 * `authorized`: the request carries an Authorization header (a link's viewer), so it isn't kept. Any file under `assets`
 * is looked for in the caches, since a tab of an earlier version asks for that version's files.
 */
export function route(url: URL, mode: string, origin: string, files: ReadonlySet<string>, authorized = false, assets = "/assets/"): Route {
  if (url.origin !== origin) return "network";
  if (ATTACHMENT_PATH.test(url.pathname) && url.search === "" && !authorized) return "attachment";
  if (url.pathname.startsWith("/api/") || url.pathname === "/api" || url.pathname.startsWith("/sync")) return "network";
  if (mode === "navigate") return "shell";
  return files.has(url.pathname) || url.pathname.startsWith(assets) ? "asset" : "network";
}

type Scope = {
  location: { origin: string };
  addEventListener(type: string, listener: (event: never) => void): void;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void>; matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<readonly Tab[]> };
  registration: { installing: unknown; waiting: unknown };
  /** This worker itself; `redundant` once another has taken its place. */
  serviceWorker?: { state: string };
};
type Tab = { url: string; postMessage(message: unknown, transfer: Transferable[]): void };
type MessageEventLike = WaitEvent & { data: unknown; ports: readonly Pick<MessagePort, "postMessage">[] };

/** What the app and its worker say to each other. install/updates.ts has its own copy: the worker must be one file. */
export const ASK_VERSION = "fw:version";
export const TIDY = "fw:tidy";
/** How long a tab has to say which version it runs. */
export const ANSWER_MS = 2_000;

/** The version a tab runs, or null when it doesn't say. */
function versionOf(tab: Tab, wait: number): Promise<string | null> {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    const done = (version: unknown) => {
      clearTimeout(timer);
      port1.close();
      resolve(typeof version === "string" ? version : null);
    };
    const timer = setTimeout(done, wait, null);
    port1.onmessage = (event: MessageEvent) => done(event.data);
    tab.postMessage(ASK_VERSION, [port2]);
  });
}
type FetchEvent = { request: Request; respondWith(response: Promise<Response>): void };
type WaitEvent = { waitUntil(work: Promise<unknown>): void };

/** Wires the worker's install, activate and fetch handlers. Separate from the global, so tests can drive it. */
export function installHandlers(scope: Scope, manifest: Manifest, cacheStorage: CacheStorage, fetcher: typeof fetch, answerMs = ANSWER_MS): void {
  const shell = manifest.shell ?? SHELL;
  const prefix = manifest.cache ?? CACHE_PREFIX;
  const name = `${prefix}${manifest.version}`;
  const files = new Set(manifest.files);
  const assets = `${shell}assets/`;
  const { origin } = scope.location;
  // What's under assets/ is named by its content. The rest must come from the server: the browser's own copy of the page
  // may be the version before's.
  const fresh = (path: string) => (path.startsWith(assets) ? path : new Request(new URL(path, origin), { cache: "reload" }));
  const olderCaches = async () => (await cacheStorage.keys()).filter((k) => k.startsWith(prefix) && k !== name);

  /** Deletes the files of versions no tab runs. */
  const tidy = async (): Promise<void> => {
    const older = await olderCaches();
    if (older.length === 0) return;
    // The import check has a worker and caches of its own; a read-only link's page, and a file opened by itself, load
    // nothing later.
    const tabs = (await scope.clients.matchAll({ type: "window", includeUncontrolled: true })).filter((tab) => !/^\/(check|s|api)\//.test(new URL(tab.url).pathname));
    const running = await Promise.all(tabs.map((tab) => versionOf(tab, answerMs)));
    if (running.includes(null)) return;
    // A version being fetched has a cache and no tab yet, and that worker does the tidying once it takes over. Looked for
    // last, since the tabs had time to answer: going back to an earlier version fills a cache that was in the list.
    if (scope.registration.installing !== null || scope.registration.waiting !== null || scope.serviceWorker?.state === "redundant") return;
    await Promise.all(older.filter((k) => !running.includes(k.slice(prefix.length))).map((k) => cacheStorage.delete(k)));
  };
  scope.addEventListener("install", (event: WaitEvent) => {
    event.waitUntil(cacheStorage.open(name).then((cache) => cache.addAll([shell, ...manifest.files].map(fresh))).then(() => scope.skipWaiting()));
  });
  scope.addEventListener("activate", (event: WaitEvent) => {
    if (manifest.keep === true) event.waitUntil(scope.clients.claim());
    else event.waitUntil(olderCaches().then((keys) => Promise.all(keys.map((k) => cacheStorage.delete(k)))).then(() => scope.clients.claim()));
  });
  scope.addEventListener("message", (event: MessageEventLike) => {
    if (event.data === ASK_VERSION) event.ports[0]?.postMessage(manifest.version);
    else if (event.data === TIDY && manifest.keep === true) event.waitUntil(tidy());
  });
  scope.addEventListener("fetch", (event: FetchEvent) => {
    if (event.request.method !== "GET") return;
    const kind = route(new URL(event.request.url), event.request.mode, origin, files, event.request.headers.has("authorization"), assets);
    if (kind === "shell") {
      // Checked with the server even on Back, which otherwise shows the browser's own copy of the page: that can be of a
      // version whose files are gone.
      event.respondWith(fetcher(event.request, { cache: "no-cache" }).catch(async () => (await cacheStorage.match(shell, { cacheName: name, ignoreVary: true })) ?? Response.error()));
    } else if (kind === "attachment") {
      event.respondWith(attachment(event.request, cacheStorage, fetcher));
    } else if (kind === "asset") {
      // ignoreVary: servers often send "Vary: Origin", and module scripts are requested with an Origin header that the
      // install-time fetch didn't send. These files are content-hashed, so their bodies never vary.
      event.respondWith(
        (async () => {
          const found = (cacheName: string) => cacheStorage.match(event.request, { cacheName, ignoreVary: true });
          const hit = await found(name);
          if (hit !== undefined) return hit;
          if (manifest.keep === true) {
            for (const older of await olderCaches()) {
              const kept = await found(older);
              if (kept !== undefined) return kept;
            }
          }
          return fetcher(event.request);
        })(),
      );
    }
  });
}

/** Network first; a stored copy only when the network can't be reached. */
async function attachment(request: Request, cacheStorage: CacheStorage, fetcher: typeof fetch): Promise<Response> {
  let response: Response;
  try {
    response = await fetcher(request);
  } catch {
    const kept = await cacheStorage.match(request, { cacheName: ATTACHMENT_CACHE, ignoreVary: true, ignoreSearch: true });
    return kept ?? Response.error();
  }
  // Keeping or forgetting the copy never holds up the answer, and never fails it.
  const keep = async () => {
    const cache = await cacheStorage.open(ATTACHMENT_CACHE);
    if (response.status === 200) {
      await cache.put(request, response.clone());
      await trim(cache, ATTACHMENT_BUDGET);
    } else if (response.status === 401 || response.status === 403 || response.status === 404) {
      await cache.delete(request, { ignoreVary: true });
    }
  };
  if (response.status === 200) {
    // The copy is read from a clone before the page reads the answer.
    await keep().catch(() => {});
  } else void keep().catch(() => {});
  return response;
}

/** Deletes the oldest kept attachments until those left fit in `budget` bytes. A copy of unknown size counts in full. */
export async function trim(cache: Cache, budget: number): Promise<number> {
  const keys = await cache.keys();
  const sizes: number[] = [];
  for (const key of keys) {
    const hit = await cache.match(key, { ignoreVary: true });
    const header = hit?.headers.get("content-length") ?? null;
    const length = header === null || !/^\d+$/.test(header) ? budget : Number(header);
    sizes.push(length);
  }
  let total = sizes.reduce((a, b) => a + b, 0);
  let removed = 0;
  // Cache keys come oldest first: put replaces an entry by adding it again at the end.
  for (let i = 0; i < keys.length && total > budget; i++) {
    await cache.delete(keys[i]!, { ignoreVary: true });
    total -= sizes[i]!;
    removed++;
  }
  return removed;
}

/** The build sets `self.__PRECACHE__` before this code runs (see precache.ts). */
const global = globalThis as unknown as Partial<Scope> & { registration?: unknown; __PRECACHE__?: Manifest };
if (global.registration !== undefined && global.__PRECACHE__ !== undefined) {
  installHandlers(global as Scope, global.__PRECACHE__, caches, fetch.bind(globalThis));
}
