import { describe, expect, it } from "vitest";
import { CACHE_PREFIX, installHandlers, route, SHELL, type Manifest } from "./sw.ts";

const ORIGIN = "https://app.test";
const files = new Set(["/assets/main-1.js"]);
const at = (path: string, origin = ORIGIN) => new URL(path, origin);

/** A fake worker scope and cache storage that record what the worker does. */
function setup(manifest: Manifest = { version: "v2", files: ["/assets/main-1.js"] }, online = true) {
  const listeners = new Map<string, (event: never) => void>();
  const stored = new Map<string, Map<string, Response>>([["fw-shell-v1", new Map()], ["other-cache", new Map()]]);
  const calls: string[] = [];
  const cacheStorage = {
    open: async (name: string) => {
      if (!stored.has(name)) stored.set(name, new Map());
      return { addAll: async (urls: string[]) => urls.forEach((u) => stored.get(name)!.set(u, new Response(`cached ${u}`))) };
    },
    keys: async () => [...stored.keys()],
    delete: async (name: string) => stored.delete(name),
    match: async (request: Request | string, options?: { cacheName?: string; ignoreVary?: boolean }) => {
      calls.push(`match ignoreVary=${options?.ignoreVary === true}`);
      const key = typeof request === "string" ? request : new URL(request.url).pathname;
      return stored.get(options?.cacheName ?? "")?.get(key);
    },
  } as unknown as CacheStorage;
  const fetcher = (async (request: Request) => {
    calls.push(`fetch ${new URL(request.url).pathname}`);
    if (!online) throw new TypeError("offline");
    return new Response(`network ${new URL(request.url).pathname}`);
  }) as unknown as typeof fetch;
  const scope = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: never) => void) => listeners.set(type, listener),
    skipWaiting: async () => void calls.push("skipWaiting"),
    clients: { claim: async () => void calls.push("claim") },
  };
  installHandlers(scope, manifest, cacheStorage, fetcher);
  const wait = async (type: string) => {
    let work: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ waitUntil: (p: Promise<unknown>) => (work = p) } as never);
    await work;
  };
  const request = async (path: string, mode = "cors", method = "GET") => {
    let answer: Promise<Response> | null = null;
    listeners.get("fetch")!({ request: { url: `${ORIGIN}${path}`, mode, method, headers: new Headers() }, respondWith: (r: Promise<Response>) => (answer = r) } as never);
    return answer === null ? null : (await (answer as Promise<Response>)).text();
  };
  return { stored, calls, wait, request };
}

describe("positive", () => {
  it("routes navigations to the shell, built files to the cache, and leaves the rest alone", () => {
    expect(route(at("/p/p_1"), "navigate", ORIGIN, files)).toBe("shell");
    expect(route(at("/assets/main-1.js"), "cors", ORIGIN, files)).toBe("asset");
    expect(route(at("/favicon.ico"), "no-cors", ORIGIN, files)).toBe("network");
  });

  it("precaches the shell and files on install, and drops older shells on activate", async () => {
    const { stored, calls, wait } = setup();
    await wait("install");
    expect([...stored.get(`${CACHE_PREFIX}v2`)!.keys()]).toEqual([SHELL, "/assets/main-1.js"]);
    await wait("activate");
    expect([...stored.keys()].sort()).toEqual(["fw-shell-v2", "other-cache"]);
    expect(calls).toEqual(["skipWaiting", "claim"]);
  });

  it("serves the page from the network when online, and the cached shell offline", async () => {
    const online = setup();
    await online.wait("install");
    expect(await online.request("/p/p_1", "navigate")).toBe("network /p/p_1");
    const offline = setup(undefined, false);
    await offline.wait("install");
    expect(await offline.request("/p/p_1", "navigate")).toBe("cached /");
    expect(await offline.request("/assets/main-1.js")).toBe("cached /assets/main-1.js");
    // Every cache lookup ignores Vary, or a "Vary: Origin" response would never match a module script's request.
    expect(offline.calls.filter((c) => c.startsWith("match"))).toEqual(["match ignoreVary=true", "match ignoreVary=true"]);
  });
});

describe("positive, a second shell", () => {
  it("caches and serves its own shell, and leaves the other shell's caches alone when it activates", async () => {
    const check: Manifest = { version: "c1", files: ["/check/assets/a.js"], shell: "/check/", cache: "fw-check-" };
    const online = setup(check);
    await online.wait("install");
    expect([...online.stored.get("fw-check-c1")!.keys()]).toEqual(["/check/", "/check/assets/a.js"]);
    online.stored.set("fw-check-c0", new Map());
    await online.wait("activate");
    expect([...online.stored.keys()].sort()).toEqual(["fw-check-c1", "fw-shell-v1", "other-cache"]);
    const offline = setup(check, false);
    await offline.wait("install");
    expect(await offline.request("/check/", "navigate")).toBe("cached /check/");
  });
});

describe("negative", () => {
  it("never answers API or sync requests, other origins, or anything but GET", async () => {
    for (const path of ["/api/pages", "/api", "/sync", "/sync/x"]) expect(route(at(path), "navigate", ORIGIN, files), path).toBe("network");
    expect(route(at("/p/1", "https://evil.test"), "navigate", ORIGIN, files)).toBe("network");
    const { request, calls } = setup();
    expect(await request("/api/pages")).toBeNull();
    expect(await request("/p/1", "navigate", "POST")).toBeNull();
    expect(calls).toEqual([]);
  });
});

describe("edge cases", () => {
  it("fetches a built file the cache doesn't have yet, and fails cleanly offline with no shell", async () => {
    const { request } = setup();
    expect(await request("/assets/main-1.js")).toBe("network /assets/main-1.js");
    const offline = setup(undefined, false);
    const answer = await offline.request("/p/1", "navigate").catch((e: unknown) => e);
    expect(answer).toBe("");
  });

  it("doesn't treat a path that merely starts with /api as the API", () => {
    expect(route(at("/apiary"), "navigate", ORIGIN, files)).toBe("shell");
  });
});
