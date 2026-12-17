import { describe, expect, it } from "vitest";
import { PreviewFailed } from "../previews/fetch.ts";
import {
  addressKey,
  CACHE_SIZE,
  clientOfDocument,
  FAILED_KEEP_S,
  isLoopback,
  isMetadataId,
  MAX_KEEP_S,
  MetadataClients,
  MIN_KEEP_S,
  OAuthClientError,
  redirectAllowed,
  redirectOf,
  type Fetch,
} from "./clients.ts";

/**
 * OAuth clients (M6 PR 4a, decision 0085): which redirect addresses a client may have and use, which client ids name
 * a metadata document, what such a document must say, and how documents are kept in memory.
 */
const URL_ID = "https://agent.example/oauth/client.json";
const doc = (over: Record<string, unknown> = {}) => ({ client_id: URL_ID, client_name: "Agent", redirect_uris: ["https://agent.example/cb"], ...over });

/** A fetch that answers from a script, counting calls, with a clock the test moves. */
function scripted(answers: Array<() => Promise<{ value: unknown; maxAgeS: number | null }>>) {
  const calls: string[] = [];
  const fetch = (async (url: string) => {
    calls.push(url);
    return (answers.shift() ?? (() => Promise.reject(new PreviewFailed("status 404"))))();
  }) as Fetch;
  return { fetch, calls };
}

describe("positive", () => {
  it("takes https redirects and http ones to this computer", () => {
    expect(redirectOf("https://agent.example/cb?x=1")?.href).toBe("https://agent.example/cb?x=1");
    for (const r of ["http://127.0.0.1:5000/cb", "http://[::1]/cb", "http://localhost:3000/cb"]) expect(redirectOf(r), r).not.toBeNull();
    expect(isLoopback("http://127.0.0.1:5000/cb")).toBe(true);
    expect(isLoopback("https://agent.example/cb")).toBe(false);
  });

  it("matches a redirect exactly, or a loopback IP's with another port", () => {
    expect(redirectAllowed("https://agent.example/cb", ["https://agent.example/cb"])).toBe(true);
    expect(redirectAllowed("http://127.0.0.1:61000/cb", ["http://127.0.0.1/cb"])).toBe(true);
    expect(redirectAllowed("http://[::1]:61000/cb?x=1", ["http://[::1]:5000/cb?x=1"])).toBe(true);
  });

  it("knows a metadata document's id, and reads the document's client", () => {
    expect(isMetadataId(URL_ID)).toBe(true);
    expect(isMetadataId("https://agent.example/a?b=c")).toBe(true);
    expect(clientOfDocument(URL_ID, doc())).toEqual({ kind: "metadata", id: URL_ID, name: "Agent", redirectUris: ["https://agent.example/cb"], refresh: true });
    expect(clientOfDocument(URL_ID, doc({ token_endpoint_auth_method: "none" })).name).toBe("Agent");
  });

  it("keeps a good document for its max-age, within five minutes and a day, and fetches it once", async () => {
    let now = 0;
    const { fetch, calls } = scripted([async () => ({ value: doc(), maxAgeS: 600 }), async () => ({ value: doc({ client_name: "Renamed" }), maxAgeS: null })]);
    const clients = new MetadataClients(fetch, () => now);
    expect((await clients.get(URL_ID))?.name).toBe("Agent");
    now = 599_000;
    expect((await clients.get(URL_ID))?.name).toBe("Agent");
    expect(calls).toHaveLength(1);
    now = 600_001;
    expect((await clients.get(URL_ID))?.name).toBe("Renamed");
    expect(calls).toHaveLength(2);
  });

  it("keys a registration's address by itself, or an IPv6 address by its /64", () => {
    expect(addressKey("10.1.2.3")).toBe("10.1.2.3");
    expect(addressKey("2001:db8:1:2:aaaa::1")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:0db8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
  });
});

describe("negative", () => {
  it("refuses other schemes, fragments, user info, wildcards' hosts and over-long addresses", () => {
    for (const r of ["http://agent.example/cb", "https://agent.example/cb#x", "https://agent.example/cb#", "https://u:p@agent.example/cb", "javascript:alert(1)", "cursor://cb", "data:text/html,x", "", "nope", 5, null]) {
      expect(redirectOf(r), String(r)).toBeNull();
    }
    expect(redirectOf(`https://agent.example/${"a".repeat(2_000)}`)).toBeNull();
  });

  it("matches no other path, host or scheme, and never a localhost or https port that differs", () => {
    expect(redirectAllowed("https://agent.example/cb2", ["https://agent.example/cb"])).toBe(false);
    expect(redirectAllowed("https://agent.example:444/cb", ["https://agent.example/cb"])).toBe(false);
    expect(redirectAllowed("http://localhost:3001/cb", ["http://localhost:3000/cb"])).toBe(false);
    expect(redirectAllowed("http://127.0.0.1:5000/cb", ["http://[::1]/cb"])).toBe(false);
    expect(redirectAllowed("http://127.0.0.1:5000/other", ["http://127.0.0.1/cb"])).toBe(false);
    expect(redirectAllowed("http://evil.example/cb", ["http://127.0.0.1/cb"])).toBe(false);
  });

  it("names no document by an address that isn't one: http, no path, a port, a fragment, user info, dot segments", () => {
    for (const id of ["http://agent.example/c.json", "https://agent.example", "https://agent.example/", "https://agent.example:8443/c.json", "https://agent.example/c.json#x", "https://u@agent.example/c.json", "https://agent.example/a/../c.json", "https://agent.example/a/%2e%2e/c.json", "https://Agent.example/c.json", `https://agent.example/${"a".repeat(2_000)}`, "cli_abc"]) {
      expect(isMetadataId(id), id).toBe(false);
    }
  });

  it("refuses a document that isn't an object, names another id, has a secret, or lacks a name or redirects", () => {
    const refused = (value: unknown) => expect(() => clientOfDocument(URL_ID, value)).toThrow(OAuthClientError);
    refused(null);
    refused([doc()]);
    refused("text");
    refused(doc({ client_id: "https://claude.example/client.json" }));
    refused(doc({ token_endpoint_auth_method: "private_key_jwt" }));
    refused(doc({ client_name: undefined }));
    refused(doc({ client_name: "‮gnp.exe" }));
    refused(doc({ redirect_uris: [] }));
    refused(doc({ redirect_uris: ["http://agent.example/cb"] }));
    refused(doc({ redirect_uris: "https://agent.example/cb" }));
  });

  it("fetches no more than its limits at once and in a minute, keeping nothing for what it didn't fetch", async () => {
    let now = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const why: string[] = [];
    const calls: string[] = [];
    const fetch = (async (url: string) => {
      calls.push(url);
      await gate;
      return { value: doc({ client_id: url }), maxAgeS: 3600 };
    }) as Fetch;
    const clients = new MetadataClients(fetch, () => now, (_u, reason) => why.push(reason), { atOnce: 2, perMinute: 3 });
    const id = (i: number) => `https://a${i}.example/c.json`;
    const first = [clients.get(id(1)), clients.get(id(2))];
    expect(await clients.get(id(3))).toBeNull();
    release();
    expect((await Promise.all(first)).map((c) => c?.name)).toEqual(["Agent", "Agent"]);
    // Not kept: once there's room, it's fetched. Then the minute's three are used up.
    expect((await clients.get(id(3)))?.name).toBe("Agent");
    expect(await clients.get(id(4))).toBeNull();
    expect(why).toEqual(["too many fetches just now", "too many fetches just now"]);
    now = 60_000;
    expect((await clients.get(id(4)))?.name).toBe("Agent");
    expect(calls).toEqual([id(1), id(2), id(3), id(4)]);
  });

  it("answers null for every failure, keeps it a minute, and logs why", async () => {
    let now = 0;
    const why: string[] = [];
    const { fetch, calls } = scripted([async () => Promise.reject(new PreviewFailed("address not public")), async () => ({ value: doc({ client_id: "https://x.example/y" }), maxAgeS: 3600 }), async () => Promise.reject(new Error("boom"))]);
    const clients = new MetadataClients(fetch, () => now, (_url, reason) => why.push(reason));
    expect(await clients.get(URL_ID)).toBeNull();
    now = (FAILED_KEEP_S - 1) * 1000;
    expect(await clients.get(URL_ID)).toBeNull();
    expect(calls).toHaveLength(1);
    now = (FAILED_KEEP_S + 1) * 1000;
    expect(await clients.get(URL_ID)).toBeNull();
    now = (FAILED_KEEP_S * 3) * 1000;
    expect(await clients.get(URL_ID)).toBeNull();
    expect(why).toEqual(["address not public", "its client_id isn't its address", "error"]);
  });
});

describe("edge cases", () => {
  it("keeps a document at least five minutes and at most a day, whatever it says", async () => {
    let now = 0;
    const { fetch, calls } = scripted([async () => ({ value: doc(), maxAgeS: 0 }), async () => ({ value: doc(), maxAgeS: 10 ** 9 }), async () => ({ value: doc(), maxAgeS: 1 })]);
    const clients = new MetadataClients(fetch, () => now);
    await clients.get(URL_ID);
    now = MIN_KEEP_S * 1000 - 1;
    await clients.get(URL_ID);
    expect(calls).toHaveLength(1);
    now = MIN_KEEP_S * 1000 + 1;
    await clients.get(URL_ID);
    expect(calls).toHaveLength(2);
    now += MAX_KEEP_S * 1000 - 1;
    await clients.get(URL_ID);
    expect(calls).toHaveLength(2);
    now += 2;
    await clients.get(URL_ID);
    expect(calls).toHaveLength(3);
  });

  it("fetches a URL once however many ask at the same moment", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { fetch, calls } = scripted([async () => (await gate, { value: doc(), maxAgeS: null })]);
    const clients = new MetadataClients(fetch);
    const asks = Array.from({ length: 10 }, () => clients.get(URL_ID));
    release();
    expect((await Promise.all(asks)).every((c) => c?.name === "Agent")).toBe(true);
    expect(calls).toHaveLength(1);
  });

  it("holds at most CACHE_SIZE documents, dropping the least recently used", async () => {
    const fetch = (async (url: string) => ({ value: doc({ client_id: url }), maxAgeS: 3600 })) as Fetch;
    const unlimited = { atOnce: 10_000, perMinute: 10_000 };
    const clients = new MetadataClients(fetch, undefined, undefined, unlimited);
    const id = (i: number) => `https://a${i}.example/c.json`;
    for (let i = 0; i <= CACHE_SIZE; i++) await clients.get(id(i));
    expect(clients.size).toBe(CACHE_SIZE);
    // The first was dropped; asking again fetches it, and the cache stays full.
    const seen: string[] = [];
    const counting = new MetadataClients((async (url: string) => (seen.push(url), { value: doc({ client_id: url }), maxAgeS: 3600 })) as Fetch, undefined, undefined, unlimited);
    for (let i = 0; i < CACHE_SIZE; i++) await counting.get(id(i));
    await counting.get(id(0));
    await counting.get(id(CACHE_SIZE));
    await counting.get(id(0));
    expect(seen.filter((u) => u === id(0))).toHaveLength(1);
    expect(seen.filter((u) => u === id(1))).toHaveLength(1);
    await counting.get(id(1));
    expect(seen.filter((u) => u === id(1))).toHaveLength(2);
  });

  it("cuts a long name to 100 characters at a character, and keeps emoji whole", () => {
    expect(clientOfDocument(URL_ID, doc({ client_name: `  ${"a".repeat(150)}  ` })).name).toBe("a".repeat(100));
    expect(clientOfDocument(URL_ID, doc({ client_name: "🤖".repeat(120) })).name).toBe("🤖".repeat(100));
    expect(clientOfDocument(URL_ID, doc({ redirect_uris: Array.from({ length: 10 }, (_, i) => `https://a.example/${i}`) })).redirectUris).toHaveLength(10);
    expect(() => clientOfDocument(URL_ID, doc({ redirect_uris: Array.from({ length: 11 }, (_, i) => `https://a.example/${i}`) }))).toThrow(OAuthClientError);
  });

  it("keys IPv6 shorthand, a leading ::, and anything that isn't an address", () => {
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
    expect(addressKey("fe80::")).toBe("fe80:0:0:0::/64");
    expect(addressKey("local")).toBe("local");
    // An IPv4 address written as IPv6 is keyed as itself, not as one /64 every IPv4 client would share.
    expect(addressKey("::ffff:10.1.2.3")).toBe("10.1.2.3");
    expect(addressKey("::FFFF:10.1.2.4")).toBe("10.1.2.4");
    expect(addressKey("")).toBe("unknown");
  });
});
