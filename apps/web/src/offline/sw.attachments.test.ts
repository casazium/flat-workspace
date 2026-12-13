import { describe, expect, it } from "vitest";
import { ATTACHMENT_CACHE as APP_CACHE, claimAttachmentCache, clearAttachmentCache, OWNER_KEY } from "../attachments/cache.ts";
import { ATTACHMENT_BUDGET, ATTACHMENT_CACHE, installHandlers, route, trim } from "./sw.ts";

/**
 * Attachments kept by the service worker (M4 PR 1; decision 0060): asked of the network first, kept for offline,
 * forgotten when refused, within a byte budget, and never for a link's viewer. The app clears them at sign-out and
 * when someone else signs in.
 */

const ORIGIN = "https://app.test";
const ID = "a_0123456789abcdefgh";
const at = (path: string) => new URL(path, ORIGIN);

/** A cache that keeps entries in the order they were last put, as the Cache API does. */
class FakeCache {
  entries = new Map<string, Response>();
  key = (r: Request | string) => (typeof r === "string" ? new URL(r, ORIGIN).href : r.url);
  async put(r: Request, response: Response) {
    const body = await response.arrayBuffer();
    this.entries.delete(this.key(r));
    this.entries.set(this.key(r), new Response(body, { status: response.status, headers: response.headers }));
  }
  async match(r: Request | string) {
    return this.entries.get(this.key(r))?.clone();
  }
  async delete(r: Request | string) {
    return this.entries.delete(this.key(r));
  }
  async keys() {
    return [...this.entries.keys()].map((url) => new Request(url));
  }
}

function setup(answer: (request: Request) => Response | Promise<Response>) {
  const caches = new Map<string, FakeCache>();
  const open = (name: string) => {
    if (!caches.has(name)) caches.set(name, new FakeCache());
    return caches.get(name)!;
  };
  const cacheStorage = {
    open: async (name: string) => open(name),
    match: async (r: Request, options?: { cacheName?: string }) => caches.get(options?.cacheName ?? "")?.match(r),
    keys: async () => [...caches.keys()],
    delete: async (name: string) => caches.delete(name),
  } as unknown as CacheStorage;
  const fetched: string[] = [];
  const fetcher = (async (request: Request) => {
    fetched.push(new URL(request.url).pathname);
    return answer(request);
  }) as unknown as typeof fetch;
  let onFetch: (event: never) => void = () => {};
  installHandlers(
    { location: { origin: ORIGIN }, addEventListener: (type, listener) => void (type === "fetch" && (onFetch = listener)), skipWaiting: async () => {}, clients: { claim: async () => {}, matchAll: async () => [] }, registration: { installing: null, waiting: null } },
    { version: "v1", files: [] },
    cacheStorage,
    fetcher,
  );
  const get = async (path: string, headers: Record<string, string> = {}) => {
    let answered: Promise<Response> | null = null;
    onFetch({ request: new Request(`${ORIGIN}${path}`, { headers }), respondWith: (r: Promise<Response>) => (answered = r) } as never);
    return answered === null ? null : await (answered as Promise<Response>);
  };
  return { kept: () => open(ATTACHMENT_CACHE), fetched, get };
}
const image = (body = "png-bytes") => new Response(body, { status: 200, headers: { "content-type": "image/png", "content-length": String(body.length) } });

describe("positive", () => {
  it("routes only an attachment's own address, without a token, to the attachment cache", () => {
    expect(route(at(`/api/attachments/${ID}`), "no-cors", ORIGIN, new Set())).toBe("attachment");
    expect(route(at(`/api/attachments/${ID}`), "cors", ORIGIN, new Set(), true)).toBe("network");
    expect(route(at("/api/attachments"), "cors", ORIGIN, new Set())).toBe("network");
    expect(route(at(`/api/attachments/${ID}?page=x`), "cors", ORIGIN, new Set())).toBe("network");
    expect(route(new URL(`/api/attachments/${ID}`, "https://other.test"), "cors", ORIGIN, new Set())).toBe("network");
  });

  it("answers from the network and keeps a copy, then answers from the copy offline", async () => {
    let online = true;
    const worker = setup(() => (online ? image() : Promise.reject(new TypeError("offline"))));
    expect(await (await worker.get(`/api/attachments/${ID}`))!.text()).toBe("png-bytes");
    expect(worker.kept().entries.size).toBe(1);
    online = false;
    const offline = (await worker.get(`/api/attachments/${ID}`))!;
    expect(offline.status).toBe(200);
    expect(await offline.text()).toBe("png-bytes");
    expect(worker.fetched).toEqual([`/api/attachments/${ID}`, `/api/attachments/${ID}`]);
  });

  it("clears the copies at sign-out, and when someone else signs in, but keeps them for the same person", async () => {
    const deleted: string[] = [];
    const storage = { delete: async (name: string) => (deleted.push(name), true) };
    const store = new Map<string, string>();
    const local = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    expect(await claimAttachmentCache("u_ada", storage, local)).toBe(true);
    expect(await claimAttachmentCache("u_ada", storage, local)).toBe(false);
    expect(await claimAttachmentCache("u_bo", storage, local)).toBe(true);
    expect(store.get(OWNER_KEY)).toBe("u_bo");
    await clearAttachmentCache(storage, local);
    expect(store.has(OWNER_KEY)).toBe(false);
    expect(deleted).toEqual([APP_CACHE, APP_CACHE, APP_CACHE]);
    expect(APP_CACHE).toBe(ATTACHMENT_CACHE);
  });
});

describe("negative", () => {
  it("forgets a kept copy the server refuses, and doesn't answer it from the copy", async () => {
    for (const status of [401, 403, 404]) {
      let refuse = false;
      const worker = setup(() => (refuse ? new Response("no", { status }) : image()));
      await worker.get(`/api/attachments/${ID}`);
      expect(worker.kept().entries.size).toBe(1);
      refuse = true;
      expect((await worker.get(`/api/attachments/${ID}`))!.status).toBe(status);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(worker.kept().entries.size, String(status)).toBe(0);
    }
  });

  it("keeps nothing a link's viewer fetches with a token, or that isn't a whole file", async () => {
    const worker = setup((request) => (request.headers.has("authorization") ? image() : new Response("x", { status: 500 })));
    expect((await worker.get(`/api/attachments/${ID}`, { authorization: "Bearer t" })) === null).toBe(true);
    expect((await worker.get(`/api/attachments/${ID}`))!.status).toBe(500);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(worker.kept().entries.size).toBe(0);
  });

  it("fails offline for an attachment never kept", async () => {
    const worker = setup(() => Promise.reject(new TypeError("offline")));
    expect((await worker.get(`/api/attachments/${ID}`))!.type).toBe("error");
  });

  it("does nothing to clear where there are no caches or no storage", async () => {
    await expect(clearAttachmentCache(null, null)).resolves.toBeUndefined();
    expect(await claimAttachmentCache("u_ada", null, null)).toBe(true);
  });
});

describe("edge cases", () => {
  it("deletes the oldest copies first to stay within the budget, and counts a re-fetched copy as new", async () => {
    const cache = new FakeCache();
    const sized = (n: number) => new Response("x", { headers: { "content-length": String(n) } });
    await cache.put(new Request(`${ORIGIN}/a`), sized(40));
    await cache.put(new Request(`${ORIGIN}/b`), sized(40));
    await cache.put(new Request(`${ORIGIN}/c`), sized(40));
    await cache.put(new Request(`${ORIGIN}/a`), sized(40));
    expect(await trim(cache as unknown as Cache, 100)).toBe(1);
    expect([...cache.entries.keys()].map((k) => new URL(k).pathname)).toEqual(["/c", "/a"]);
    expect(await trim(cache as unknown as Cache, 80)).toBe(0);
    expect(await trim(cache as unknown as Cache, 79)).toBe(1);
  });

  it("counts a copy of unknown size as filling the budget, so it never crowds out more than itself plus older ones", async () => {
    const cache = new FakeCache();
    await cache.put(new Request(`${ORIGIN}/known`), new Response("x", { headers: { "content-length": "10" } }));
    await cache.put(new Request(`${ORIGIN}/unknown`), new Response("x"));
    expect(await trim(cache as unknown as Cache, 100)).toBe(1);
    expect([...cache.entries.keys()].map((k) => new URL(k).pathname)).toEqual(["/unknown"]);
    expect(await trim(cache as unknown as Cache, 100)).toBe(0);
  });

  it("keeps 200 MB at most, and answers even when keeping the copy fails", async () => {
    expect(ATTACHMENT_BUDGET).toBe(200 * 1024 * 1024);
    const worker = setup(() => image());
    worker.kept().put = async () => {
      throw new Error("quota");
    };
    expect(await (await worker.get(`/api/attachments/${ID}`))!.text()).toBe("png-bytes");
  });
});
