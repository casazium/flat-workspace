import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isPublicAddress, type AddressRules } from "./address.ts";
import { fetchJson, JSON_MAX_BYTES, JSON_RULES, JSON_USER_AGENT, maxAgeOf, PreviewFailed, type FetchOptions, type Lookup } from "./fetch.ts";

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
/**
 * Fetching an OAuth client's metadata document (M6 PR 4a, decision 0085): the same address rules as link previews,
 * but JSON only, a small limit, and no redirects at all; and how long its answer says it may be kept.
 */
const routes = new Map<string, Handler>();
const seen: Array<{ path: string; host: string | undefined; headers: http.IncomingHttpHeaders }> = [];
let server: http.Server;
let port = 0;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.push({ path: req.url ?? "", host: req.headers.host, headers: req.headers });
    const handler = routes.get(new URL(req.url ?? "/", "http://x").pathname);
    if (handler === undefined) {
      res.writeHead(404).end();
      return;
    }
    handler(req, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  port = (server.address() as AddressInfo).port;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
});
beforeEach(() => {
  routes.clear();
  seen.length = 0;
});

const html = (title: string, more = "") => `<!doctype html><html><head><title>${title}</title></head><body>${more}</body></html>`;
const page =
  (body: string | Buffer, headers: http.OutgoingHttpHeaders = { "content-type": "text/html; charset=utf-8" }, status = 200): Handler =>
  (_req, res) =>
    res.writeHead(status, headers).end(body);
const redirect =
  (location: string, status = 302): Handler =>
  (_req, res) =>
    res.writeHead(status, { location }).end();

/** Names and their answers, counting each lookup. */
function names(answers: Record<string, string[] | (() => string[])>): Lookup & { calls: string[] } {
  const calls: string[] = [];
  const lookup = async (host: string) => {
    calls.push(host);
    const found = answers[host];
    return typeof found === "function" ? found() : (found ?? []);
  };
  return Object.assign(lookup, { calls });
}

const rules = (): AddressRules => ({ ports: { "http:": String(port) }, isAllowed: (a) => a === "127.0.0.1" || isPublicAddress(a), ownHost: null });
const options = (more: Partial<FetchOptions> = {}): FetchOptions => ({ rules: rules(), lookup: names({ "site.test": ["127.0.0.1"] }), timeoutMs: 2_000, ...more });
const at = (path: string, name = "site.test") => `http://${name}:${port}${path}`;

async function failure(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(PreviewFailed);
    return (error as PreviewFailed).reason;
  }
  throw new Error("expected the fetch to fail");
}

const json = (value: unknown, headers: http.OutgoingHttpHeaders = {}) => page(JSON.stringify(value), { "content-type": "application/json", ...headers });

describe("positive", () => {
  it("reads a JSON document, asking for JSON as itself, and says how long it may be kept", async () => {
    routes.set("/c.json", json({ client_id: "x" }, { "cache-control": "public, max-age=600" }));
    expect(await fetchJson(at("/c.json"), options())).toEqual({ value: { client_id: "x" }, maxAgeS: 600 });
    expect(seen[0]!.headers["accept"]).toBe("application/json");
    expect(seen[0]!.headers["user-agent"]).toBe(JSON_USER_AGENT);
  });

  it("takes +json types and a charset", async () => {
    routes.set("/a", page('{"a":1}', { "content-type": "application/vnd.example+json; charset=utf-8" }));
    expect((await fetchJson(at("/a"), options())).value).toEqual({ a: 1 });
  });

  it("reads max-age, no-store and no-cache from Cache-Control", () => {
    expect(maxAgeOf("max-age=60")).toBe(60);
    expect(maxAgeOf('private, max-age="120"')).toBe(120);
    expect(maxAgeOf(["public", "max-age=30"])).toBe(30);
    expect(maxAgeOf("no-store")).toBe(0);
    expect(maxAgeOf("max-age=600, no-cache")).toBe(0);
  });
});

describe("negative", () => {
  it("follows no redirect, of any kind", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      routes.set("/r", redirect(at("/c.json"), status));
      routes.set("/c.json", json({}));
      expect(await failure(fetchJson(at("/r"), options())), String(status)).toBe("redirect refused");
    }
    expect(seen.map((s) => s.path)).not.toContain("/c.json");
  });

  it("refuses other types, errors, bad JSON, bad UTF-8 and a document too large", async () => {
    routes.set("/html", page("<html></html>"));
    routes.set("/missing-type", (_req, res) => res.writeHead(200).end("{}"));
    routes.set("/bad", page("{nope", { "content-type": "application/json" }));
    routes.set("/utf", page(Buffer.from([0x22, 0xff, 0x22]), { "content-type": "application/json" }));
    routes.set("/big", page(JSON.stringify({ a: "x".repeat(JSON_MAX_BYTES) }), { "content-type": "application/json" }));
    routes.set("/500", page("{}", { "content-type": "application/json" }, 500));
    expect(await failure(fetchJson(at("/html"), options()))).toBe("not json");
    expect(await failure(fetchJson(at("/missing-type"), options()))).toBe("not json");
    expect(await failure(fetchJson(at("/bad"), options()))).toBe("not json");
    expect(await failure(fetchJson(at("/utf"), options()))).toBe("not json");
    expect(await failure(fetchJson(at("/big"), options()))).toBe("too large");
    expect(await failure(fetchJson(at("/500"), options()))).toBe("status 500");
    expect(await failure(fetchJson(at("/nothing"), options()))).toBe("status 404");
  });

  it("by default reaches only https on 443 at public addresses", async () => {
    const lookup = names({ "site.test": ["127.0.0.1"] });
    expect(await failure(fetchJson(at("/c.json"), { lookup }))).toBe("address refused");
    expect(await failure(fetchJson("https://site.test:8443/c.json", { lookup }))).toBe("address refused");
    // A name that answers with a private address is refused after the lookup.
    expect(await failure(fetchJson("https://site.test/c.json", { lookup, timeoutMs: 2_000 }))).toBe("address not public");
    expect(JSON_RULES.ports).toEqual({ "https:": "443" });
    expect(lookup.calls).toEqual(["site.test"]);
  });
});

describe("edge cases", () => {
  it("takes a document of exactly the limit, and one byte over is too large", async () => {
    const fits = JSON.stringify("x".repeat(98));
    routes.set("/fits", page(fits, { "content-type": "application/json" }));
    routes.set("/over", page(`${fits} `, { "content-type": "application/json" }));
    expect((await fetchJson(at("/fits"), options({ maxBytes: 100 }))).value).toBe("x".repeat(98));
    expect(await failure(fetchJson(at("/over"), options({ maxBytes: 100 })))).toBe("too large");
  });

  it("gives up on a server that never answers within the time", async () => {
    routes.set("/slow", () => undefined);
    expect(await failure(fetchJson(at("/slow"), options({ timeoutMs: 200 })))).toBe("timed out");
  });

  it("says nothing about keeping when Cache-Control doesn't, or is odd", () => {
    expect(maxAgeOf(undefined)).toBeNull();
    expect(maxAgeOf("")).toBeNull();
    expect(maxAgeOf("public")).toBeNull();
    expect(maxAgeOf("s-maxage=60")).toBeNull();
    expect(maxAgeOf("max-age=abc")).toBeNull();
    expect(maxAgeOf("NO-STORE")).toBe(0);
    expect(maxAgeOf("no-storey")).toBeNull();
    expect(maxAgeOf("max-age=0")).toBe(0);
  });

  it("returns JSON that isn't an object as it is, for the caller to refuse", async () => {
    routes.set("/arr", json([1, 2]));
    routes.set("/null", page("null", { "content-type": "application/json" }));
    expect((await fetchJson(at("/arr"), options())).value).toEqual([1, 2]);
    expect((await fetchJson(at("/null"), options())).value).toBeNull();
  });
});
