import { describe, expect, it } from "vitest";
import { ASK_VERSION, CACHE_PREFIX, installHandlers, route, SHELL, TIDY, type Manifest } from "./sw.ts";

const ORIGIN = "https://app.test";
const files = new Set(["/assets/main-1.js"]);
/** The app's own manifest keeps older versions' files while a tab runs one. */
const KEEPS: Manifest = { version: "v2", files: ["/assets/main-1.js"], keep: true };
const at = (path: string, origin = ORIGIN) => new URL(path, origin);

/** A fake worker scope and cache storage that record what the worker does. */
function setup(manifest: Manifest = { version: "v2", files: ["/assets/main-1.js"] }, online = true) {
  const listeners = new Map<string, (event: never) => void>();
  const stored = new Map<string, Map<string, Response>>([["fw-shell-v1", new Map()], ["other-cache", new Map()]]);
  const calls: string[] = [];
  const cacheStorage = {
    open: async (name: string) => {
      if (!stored.has(name)) stored.set(name, new Map());
      return { addAll: async (asked: Array<string | Request>) =>
          asked.forEach((r) => {
            const path = typeof r === "string" ? r : new URL(r.url).pathname;
            calls.push(`add ${path} ${typeof r === "string" ? "default" : r.cache}`);
            stored.get(name)!.set(path, new Response(`cached ${path}`));
          }) };
    },
    keys: async () => [...stored.keys()],
    delete: async (name: string) => stored.delete(name),
    match: async (request: Request | string, options?: { cacheName?: string; ignoreVary?: boolean }) => {
      calls.push(`match ignoreVary=${options?.ignoreVary === true}`);
      const key = typeof request === "string" ? request : new URL(request.url).pathname;
      return stored.get(options?.cacheName ?? "")?.get(key);
    },
  } as unknown as CacheStorage;
  const fetcher = (async (request: Request, init?: RequestInit) => {
    calls.push(`fetch ${new URL(request.url).pathname}${init?.cache === undefined ? "" : ` ${init.cache}`}`);
    if (!online) throw new TypeError("offline");
    return new Response(`network ${new URL(request.url).pathname}`);
  }) as unknown as typeof fetch;
  // Tabs by the version each says it runs; null never answers.
  const tabs: Array<{ url: string; version: string | null }> = [];
  const registration: { installing: unknown; waiting: unknown } = { installing: null, waiting: null };
  const serviceWorker = { state: "activated" };
  const during: { asked: () => void } = { asked: () => {} };
  const scope = {
    registration,
    serviceWorker,
    location: { origin: ORIGIN },
    addEventListener: (type: string, listener: (event: never) => void) => listeners.set(type, listener),
    skipWaiting: async () => void calls.push("skipWaiting"),
    clients: { claim: async () => void calls.push("claim"),
      matchAll: async () =>
        tabs.map(({ url, version }) => ({
          url: `${ORIGIN}${url}`,
          postMessage: (message: unknown, [port]: Transferable[]) => {
            calls.push(`asked ${url} ${String(message)}`);
            during.asked();
            if (version !== null) (port as MessagePort).postMessage(version);
          },
        })),
    },
  };
  installHandlers(scope, manifest, cacheStorage, fetcher, 50);
  const wait = async (type: string, event: Record<string, unknown> = {}) => {
    let work: Promise<unknown> = Promise.resolve();
    listeners.get(type)!({ ...event, waitUntil: (p: Promise<unknown>) => (work = p) } as never);
    await work;
  };
  const request = async (path: string, mode = "cors", method = "GET") => {
    let answer: Promise<Response> | null = null;
    listeners.get("fetch")!({ request: { url: `${ORIGIN}${path}`, mode, method, headers: new Headers() }, respondWith: (r: Promise<Response>) => (answer = r) } as never);
    return answer === null ? null : (await (answer as Promise<Response>)).text();
  };
  const shells = () => [...stored.keys()].filter((k) => k.startsWith("fw-shell-")).sort();
  return { stored, calls, wait, request, tabs, registration, serviceWorker, during, shells, tidy: () => wait("message", { data: TIDY, ports: [] }) };
}

describe("positive", () => {
  it("routes navigations to the shell, built files to the cache, and leaves the rest alone", () => {
    expect(route(at("/p/p_1"), "navigate", ORIGIN, files)).toBe("shell");
    expect(route(at("/assets/main-1.js"), "cors", ORIGIN, files)).toBe("asset");
    expect(route(at("/favicon.ico"), "no-cors", ORIGIN, files)).toBe("network");
    // An earlier version's file, which its tabs still ask for; under its own base, the import check's too.
    expect(route(at("/assets/old.js"), "cors", ORIGIN, files)).toBe("asset");
    expect(route(at("/assets/old.js"), "cors", ORIGIN, files, false, "/check/assets/")).toBe("network");
  });

  it("precaches the shell and files on install, and drops older shells on activate", async () => {
    const { stored, calls, wait } = setup();
    await wait("install");
    expect([...stored.get(`${CACHE_PREFIX}v2`)!.keys()]).toEqual([SHELL, "/assets/main-1.js"]);
    await wait("activate");
    expect([...stored.keys()].sort()).toEqual(["fw-shell-v2", "other-cache"]);
    // The page is asked of the server, past the browser's own cache; a file named by its content needn't be.
    expect(calls).toEqual(["add / reload", "add /assets/main-1.js default", "skipWaiting", "claim"]);
  });

  it("serves the page from the network when online, and the cached shell offline", async () => {
    const online = setup();
    await online.wait("install");
    expect(await online.request("/p/p_1", "navigate")).toBe("network /p/p_1");
    // Back would otherwise show the browser's own copy, of a version whose files may be gone.
    expect(online.calls.at(-1)).toBe("fetch /p/p_1 no-cache");
    const offline = setup(undefined, false);
    await offline.wait("install");
    expect(await offline.request("/p/p_1", "navigate")).toBe("cached /");
    expect(await offline.request("/assets/main-1.js")).toBe("cached /assets/main-1.js");
    // Every cache lookup ignores Vary, or a "Vary: Origin" response would never match a module script's request.
    expect(offline.calls.filter((c) => c.startsWith("match"))).toEqual(["match ignoreVary=true", "match ignoreVary=true"]);
  });
});

describe("positive, versions side by side", () => {
  it("takes over without deleting the version before, and serves its files to the tabs still running it", async () => {
    const s = setup(KEEPS, false);
    s.stored.get("fw-shell-v1")!.set("/assets/old.js", new Response("v1's"));
    s.stored.get("fw-shell-v1")!.set("/assets/main-1.js", new Response("v1's"));
    s.stored.get("other-cache")!.set("/assets/else.js", new Response("not ours"));
    await s.wait("install");
    await s.wait("activate");
    expect(s.shells()).toEqual(["fw-shell-v1", "fw-shell-v2"]);
    expect(s.calls.at(-1)).toBe("claim");
    expect(await s.request("/assets/old.js")).toBe("v1's");
    // Its own copy first.
    expect(await s.request("/assets/main-1.js")).toBe("cached /assets/main-1.js");
    await expect(s.request("/assets/else.js")).rejects.toThrow("offline");
  });

  it("deletes the files of the versions no tab runs, and keeps those one does", async () => {
    const s = setup(KEEPS);
    await s.wait("install");
    s.stored.set("fw-shell-v0", new Map());
    s.tabs.push({ url: "/", version: "v2" }, { url: "/p/p_1", version: "v1" });
    await s.tidy();
    expect(s.shells()).toEqual(["fw-shell-v1", "fw-shell-v2"]);
    s.tabs.pop();
    await s.tidy();
    expect([...s.stored.keys()].sort()).toEqual(["fw-shell-v2", "other-cache"]);
  });

  it("says which version it is", async () => {
    const said: unknown[] = [];
    await setup(KEEPS).wait("message", { data: ASK_VERSION, ports: [{ postMessage: (m: unknown) => said.push(m) }] });
    expect(said).toEqual(["v2"]);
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
  it("keeps every version's files when a tab doesn't answer, and ignores links and the import check, which have none of them", async () => {
    const s = setup(KEEPS);
    await s.wait("install");
    s.tabs.push({ url: "/", version: "v2" }, { url: "/p/asleep", version: null });
    await s.tidy();
    expect(s.shells()).toEqual(["fw-shell-v1", "fw-shell-v2"]);
    s.tabs.splice(1, 1, { url: "/s/token", version: null }, { url: "/check/", version: null }, { url: "/api/attachments/a_1", version: null });
    await s.tidy();
    expect(s.shells()).toEqual(["fw-shell-v2"]);
    expect(s.calls.filter((c) => c.startsWith("asked"))).toEqual([`asked / ${ASK_VERSION}`, `asked /p/asleep ${ASK_VERSION}`, `asked / ${ASK_VERSION}`]);
  });

  it("leaves the caches alone while a newer version is being fetched, which no tab runs yet", async () => {
    const s = setup(KEEPS);
    s.tabs.push({ url: "/", version: "v2" });
    s.stored.set("fw-shell-v3", new Map());
    for (const state of ["installing", "waiting"] as const) {
      s.registration[state] = {};
      await s.tidy();
      expect(s.shells()).toEqual(["fw-shell-v1", "fw-shell-v3"]);
      s.registration[state] = null;
    }
    await s.tidy();
    expect(s.shells()).toEqual([]);
  });

  it("deletes nothing when another version begins to arrive, or takes over, while the tabs are asked", async () => {
    const s = setup(KEEPS);
    s.tabs.push({ url: "/", version: "v2" });
    // The server went back to v1, whose cache was in the list already.
    s.during.asked = () => (s.registration.installing = {});
    await s.tidy();
    expect(s.shells()).toEqual(["fw-shell-v1"]);
    s.registration.installing = null;
    s.during.asked = () => (s.serviceWorker.state = "redundant");
    await s.tidy();
    expect(s.shells()).toEqual(["fw-shell-v1"]);
    s.serviceWorker.state = "activated";
    s.during.asked = () => {};
    await s.tidy();
    expect(s.shells()).toEqual([]);
  });

  it("answers nothing to a message it doesn't know, and has nothing to tidy with one version or no tabs", async () => {
    const s = setup(KEEPS);
    await s.wait("message", { data: "something else", ports: [] });
    await s.wait("message", { data: ASK_VERSION, ports: [] });
    expect(s.shells()).toEqual(["fw-shell-v1"]);
    await s.tidy();
    expect(s.shells()).toEqual([]);
    s.calls.length = 0;
    s.tabs.push({ url: "/", version: "v2" });
    await s.tidy();
    expect(s.calls).toEqual([]);
    // The import check's worker keeps to what it did: it never asks.
    const check = setup({ ...KEEPS, keep: false });
    await check.tidy();
    expect(check.shells()).toEqual(["fw-shell-v1"]);
  });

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
