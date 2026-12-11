/**
 * The service worker (M1 plan, step 8): the app shell loads offline. It precaches the built files, answers page
 * navigations from the network first and the cached shell when offline, and serves built assets from the cache.
 * It never caches /api or /sync, so no workspace data is kept here; page bodies have their own local copy.
 */
/**
 * `shell` is the page answered for navigations when offline, and `cache` the prefix of this worker's caches. Both default
 * to the workspace app's; the import check's worker (at /check/, with its own scope) has its own, so neither deletes
 * the other's cache when it activates.
 */
export type Manifest = { version: string; files: string[]; shell?: string; cache?: string };
export type Route = "shell" | "asset" | "network";
export const CACHE_PREFIX = "fw-shell-";
export const SHELL = "/";

/** How to answer a request: from the shell, as a precached asset, or untouched. */
export function route(url: URL, mode: string, origin: string, files: ReadonlySet<string>): Route {
  if (url.origin !== origin) return "network";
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
    const kind = route(new URL(event.request.url), event.request.mode, scope.location.origin, files);
    if (kind === "shell") {
      event.respondWith(fetcher(event.request).catch(async () => (await cacheStorage.match(shell, { cacheName: name, ignoreVary: true })) ?? Response.error()));
    } else if (kind === "asset") {
      // ignoreVary: servers often send "Vary: Origin", and module scripts are requested with an Origin header that the
      // install-time fetch didn't send. These files are content-hashed, so their bodies never vary.
      event.respondWith(cacheStorage.match(event.request, { cacheName: name, ignoreVary: true }).then((hit) => hit ?? fetcher(event.request)));
    }
  });
}

/** The build sets `self.__PRECACHE__` before this code runs (see precache.ts). */
const global = globalThis as unknown as Partial<Scope> & { registration?: unknown; __PRECACHE__?: Manifest };
if (global.registration !== undefined && global.__PRECACHE__ !== undefined) {
  installHandlers(global as Scope, global.__PRECACHE__, caches, fetch.bind(globalThis));
}
