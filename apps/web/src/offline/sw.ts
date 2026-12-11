/**
 * The service worker (M1 plan, step 8): the app shell loads offline. It precaches the built files, answers page
 * navigations from the network first and the cached shell when offline, and serves built assets from the cache.
 * It never caches /api or /sync, with one exception: attachments (M4 PR 1; decision 0060). Those are asked of the
 * network first, every time, so access is checked whenever there is a connection; what the server sends is kept, so
 * images on pages kept on this device show offline. A refusal deletes the kept copy, the copies are limited to
 * ATTACHMENT_BUDGET bytes (oldest go first), and the app deletes them all at sign-out and when someone else signs in
 * (attachments/cache.ts). A read-only link's viewer fetches with a token, and those requests aren't kept.
 */
/**
 * `shell` is the page answered for navigations when offline, and `cache` the prefix of this worker's caches. Both default
 * to the workspace app's; the import check's worker (at /check/, with its own scope) has its own, so neither deletes
 * the other's cache when it activates.
 */
export type Manifest = { version: string; files: string[]; shell?: string; cache?: string };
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
 * `authorized`: the request carries an Authorization header (a link's viewer), so it isn't kept.
 */
export function route(url: URL, mode: string, origin: string, files: ReadonlySet<string>, authorized = false): Route {
  if (url.origin !== origin) return "network";
  if (ATTACHMENT_PATH.test(url.pathname) && url.search === "" && !authorized) return "attachment";
  if (url.pathname.startsWith("/api/") || url.pathname === "/api" || url.pathname.startsWith("/sync")) return "network";
  if (mode === "navigate") return "shell";
  return files.has(url.pathname) ? "asset" : "network";
}

type Scope = {
  location: { origin: string };
  addEventListener(type: string, listener: (event: never) => void): void;
  skipWaiting(): Promise<void>;
  clients: { claim(): Promise<void> };
};
type FetchEvent = { request: Request; respondWith(response: Promise<Response>): void };
type WaitEvent = { waitUntil(work: Promise<unknown>): void };

/** Wires the worker's install, activate and fetch handlers. Separate from the global, so tests can drive it. */
export function installHandlers(scope: Scope, manifest: Manifest, cacheStorage: CacheStorage, fetcher: typeof fetch): void {
  const shell = manifest.shell ?? SHELL;
  const prefix = manifest.cache ?? CACHE_PREFIX;
  const name = `${prefix}${manifest.version}`;
  const files = new Set(manifest.files);
  scope.addEventListener("install", (event: WaitEvent) => {
    event.waitUntil(cacheStorage.open(name).then((cache) => cache.addAll([shell, ...manifest.files])).then(() => scope.skipWaiting()));
  });
  scope.addEventListener("activate", (event: WaitEvent) => {
    event.waitUntil(
      cacheStorage
        .keys()
        .then((keys) => Promise.all(keys.filter((k) => k.startsWith(prefix) && k !== name).map((k) => cacheStorage.delete(k))))
        .then(() => scope.clients.claim()),
    );
  });
  scope.addEventListener("fetch", (event: FetchEvent) => {
    if (event.request.method !== "GET") return;
    const kind = route(new URL(event.request.url), event.request.mode, scope.location.origin, files, event.request.headers.has("authorization"));
    if (kind === "shell") {
      event.respondWith(fetcher(event.request).catch(async () => (await cacheStorage.match(shell, { cacheName: name, ignoreVary: true })) ?? Response.error()));
    } else if (kind === "attachment") {
      event.respondWith(attachment(event.request, cacheStorage, fetcher));
    } else if (kind === "asset") {
      // ignoreVary: servers often send "Vary: Origin", and module scripts are requested with an Origin header that the
      // install-time fetch didn't send. These files are content-hashed, so their bodies never vary.
      event.respondWith(cacheStorage.match(event.request, { cacheName: name, ignoreVary: true }).then((hit) => hit ?? fetcher(event.request)));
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
