import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isPublicAddress, type AddressRules } from "./address.ts";
import { fetchTitle, lookUp, MAX_BYTES, MAX_REDIRECTS, PreviewFailed, USER_AGENT, type FetchOptions, type Lookup } from "./fetch.ts";

/**
 * The fetcher (M1b PR 3, decision 0074), against a real server on this machine. The tests allow 127.0.0.1 and the
 * server's port, as nothing in production does, and give names their answers with a lookup of their own, so every
 * other rule is the production one: a redirect or a name pointing anywhere else is refused as it would be.
 */

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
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

describe("positive", () => {
  it("reads a page's title, naming the site and saying nothing about who asks", async () => {
    routes.set("/doc", page(html("Quarterly plan")));
    expect(await fetchTitle(at("/doc?q=1"), options())).toBe("Quarterly plan");
    expect(seen).toHaveLength(1);
    expect(seen[0]!.path).toBe("/doc?q=1");
    expect(seen[0]!.host).toBe(`site.test:${port}`);
    expect(seen[0]!.headers["user-agent"]).toBe(USER_AGENT);
    expect(seen[0]!.headers["cookie"]).toBeUndefined();
    expect(seen[0]!.headers["authorization"]).toBeUndefined();
    expect(seen[0]!.headers["referer"]).toBeUndefined();
    expect(seen[0]!.headers["connection"]).toBe("close");
  });

  it("reads gzip, deflate and brotli bodies, and XHTML", async () => {
    routes.set("/gz", page(zlib.gzipSync(html("Gzipped")), { "content-type": "text/html", "content-encoding": "gzip" }));
    routes.set("/df", page(zlib.deflateSync(html("Deflated")), { "content-type": "text/html", "content-encoding": "deflate" }));
    routes.set("/br", page(zlib.brotliCompressSync(html("Brotli")), { "content-type": "text/html", "content-encoding": "br" }));
    routes.set("/x", page(html("XHTML"), { "content-type": "application/xhtml+xml" }));
    expect(await fetchTitle(at("/gz"), options())).toBe("Gzipped");
    expect(await fetchTitle(at("/df"), options())).toBe("Deflated");
    expect(await fetchTitle(at("/br"), options())).toBe("Brotli");
    expect(await fetchTitle(at("/x"), options())).toBe("XHTML");
  });

  it("follows up to MAX_REDIRECTS redirects, each name looked up afresh, relative or not", async () => {
    routes.set("/1", redirect(at("/2", "other.test"), 301));
    routes.set("/2", redirect("/3", 307));
    routes.set("/3", redirect(`//site.test:${port}/end`, 308));
    routes.set("/end", page(html("Arrived")));
    const lookup = names({ "site.test": ["127.0.0.1"], "other.test": ["127.0.0.1"] });
    expect(await fetchTitle(at("/1"), options({ lookup }))).toBe("Arrived");
    expect(lookup.calls).toEqual(["site.test", "other.test", "other.test", "site.test"]);
    expect(seen.map((s) => s.host)).toEqual([`site.test:${port}`, `other.test:${port}`, `other.test:${port}`, `site.test:${port}`]);
  });

  it("connects to an address written as one without looking anything up", async () => {
    routes.set("/ip", page(html("By address")));
    const lookup = names({});
    expect(await fetchTitle(`http://127.0.0.1:${port}/ip`, options({ lookup }))).toBe("By address");
    expect(lookup.calls).toEqual([]);
  });
});

describe("negative", () => {
  it("refuses an address the rules refuse without contacting anything", async () => {
    const lookup = names({});
    for (const address of [`http://localhost:${port}/`, `http://10.0.0.1:${port}/`, `file:///etc/passwd`, at("/").replace("http:", "https:")]) {
      expect(await failure(fetchTitle(address, options({ lookup }))), address).toBe("address refused");
    }
    expect(lookup.calls).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("refuses a name with a private answer, or one private answer among public ones, before connecting", async () => {
    routes.set("/", page(html("Never")));
    const lookup = names({ "inside.test": ["10.0.0.5"], "mixed.test": ["127.0.0.1", "192.168.1.1"], "meta.test": ["169.254.169.254"], "v6.test": ["::1"], "mapped.test": ["::ffff:127.0.0.1"] });
    for (const name of ["inside.test", "mixed.test", "meta.test", "v6.test", "mapped.test"]) {
      expect(await failure(fetchTitle(at("/", name), options({ lookup }))), name).toBe("address not public");
    }
    expect(seen).toEqual([]);
  });

  it("refuses a name without answers, and an answer that isn't an address", async () => {
    expect(await failure(fetchTitle(at("/", "nowhere.test"), options()))).toBe("no address");
    expect(await failure(fetchTitle(at("/", "odd.test"), options({ lookup: names({ "odd.test": ["not-an-ip"] }) })))).toBe("address not public");
  });

  it("refuses a redirect inward, to another scheme, port or name rule, and one past MAX_REDIRECTS", async () => {
    for (const [path, location] of [
      ["/to-private", `http://10.0.0.1:${port}/`],
      ["/to-metadata", `http://169.254.169.254:${port}/latest/meta-data/`],
      ["/to-loopback6", `http://[::1]:${port}/`],
      ["/to-localhost", `http://localhost:${port}/`],
      ["/to-file", "file:///etc/passwd"],
      ["/to-port", "http://site.test:22/"],
      ["/to-user", `http://user:pw@site.test:${port}/`],
      ["/to-garbage", "http://[nope/"],
    ] as const) {
      routes.set(path, redirect(location));
      expect(await failure(fetchTitle(at(path), options())), path).toBe("redirect refused");
    }
    for (let i = 0; i <= MAX_REDIRECTS; i++) routes.set(`/hop${i}`, redirect(`/hop${i + 1}`));
    routes.set(`/hop${MAX_REDIRECTS + 1}`, page(html("Too far")));
    expect(await failure(fetchTitle(at("/hop0"), options()))).toBe("too many redirects");
    routes.set("/nowhere", (_req, res) => res.writeHead(302).end());
    expect(await failure(fetchTitle(at("/nowhere"), options()))).toBe("redirect without location");
  });

  it("refuses an error, a page that isn't HTML, one without a title, and an encoding it doesn't know", async () => {
    routes.set("/gone", page(html("Not found page"), undefined, 404));
    routes.set("/oops", page(html("Error page"), undefined, 500));
    routes.set("/json", page('{"title":"x"}', { "content-type": "application/json" }));
    routes.set("/none", page("<title>x</title>", {}));
    routes.set("/bare", page("<html><body>no title</body></html>"));
    routes.set("/zip", page(html("Zipped"), { "content-type": "text/html", "content-encoding": "compress" }));
    expect(await failure(fetchTitle(at("/gone"), options()))).toBe("status 404");
    expect(await failure(fetchTitle(at("/oops"), options()))).toBe("status 500");
    expect(await failure(fetchTitle(at("/json"), options()))).toBe("not html");
    expect(await failure(fetchTitle(at("/none"), options()))).toBe("not html");
    expect(await failure(fetchTitle(at("/bare"), options()))).toBe("no title");
    expect(await failure(fetchTitle(at("/zip"), options()))).toBe("unknown encoding");
  });

  it("fails on a closed port and a body that breaks off", async () => {
    const closed = http.createServer();
    await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise((done) => closed.close(done));
    const reason = await failure(fetchTitle(`http://127.0.0.1:${closedPort}/`, options({ rules: { ...rules(), ports: { "http:": String(closedPort) } } })));
    expect(reason).toBe("ECONNREFUSED");
    routes.set("/broken", page(Buffer.from("not gzip at all"), { "content-type": "text/html", "content-encoding": "gzip" }));
    expect(await failure(fetchTitle(at("/broken"), options()))).toMatch(/^Z_|ERR_|Error/);
  });

  it("sends no cookie a site set, on the next hop or the next fetch", async () => {
    routes.set("/set", (_req, res) => res.writeHead(302, { location: "/read", "set-cookie": "session=abc" }).end());
    routes.set("/read", page(html("Read")));
    expect(await fetchTitle(at("/set"), options())).toBe("Read");
    await fetchTitle(at("/read"), options());
    expect(seen.map((s) => s.headers["cookie"])).toEqual([undefined, undefined, undefined]);
  });
});

describe("edge cases", () => {
  it("connects to the address it checked, never to a second answer for the same name", async () => {
    routes.set("/", page(html("Pinned")));
    // A name that answers this machine once, then somewhere private: the second answer is never asked for.
    let first = true;
    const lookup = names({
      "rebind.test": () => {
        const answer = first ? ["127.0.0.1"] : ["10.0.0.1"];
        first = false;
        return answer;
      },
    });
    expect(await fetchTitle(at("/", "rebind.test"), options({ lookup }))).toBe("Pinned");
    expect(lookup.calls).toEqual(["rebind.test"]);
    // And the system's own lookup, which doesn't know the name, never ran: the connection used the checked address.
    expect(seen[0]!.host).toBe(`rebind.test:${port}`);
  });

  it("connects to exactly the address it checked, over IPv6 too, and not to another address of this machine", async () => {
    // A second server on ::1 alone. Its port is free on 127.0.0.1, so connecting anywhere but the checked ::1 fails.
    const six = http.createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(html("Over IPv6")));
    await new Promise<void>((done) => six.listen(0, "::1", done));
    try {
      const sixPort = (six.address() as AddressInfo).port;
      const sixRules: AddressRules = { ports: { "http:": String(sixPort) }, isAllowed: (a) => a === "::1", ownHost: null };
      expect(await fetchTitle(`http://six.test:${sixPort}/`, { rules: sixRules, lookup: names({ "six.test": ["::1"] }), timeoutMs: 2_000 })).toBe("Over IPv6");
      expect(await fetchTitle(`http://[::1]:${sixPort}/`, { rules: sixRules, lookup: names({}), timeoutMs: 2_000 })).toBe("Over IPv6");
    } finally {
      six.closeAllConnections();
      await new Promise((done) => six.close(done));
    }
  });

  it("gives up on a lookup that never answers, on the clock", async () => {
    const started = Date.now();
    const reason = await failure(fetchTitle(at("/", "slow.test"), options({ timeoutMs: 300, lookup: () => new Promise(() => {}) })));
    expect(reason).toBe("timed out");
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("gives up on a server that never answers, or sends its body a byte at a time, on one clock", async () => {
    routes.set("/silent", () => {});
    routes.set("/drip", (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      const timer = setInterval(() => res.write("<"), 50);
      res.on("close", () => clearInterval(timer));
    });
    for (const path of ["/silent", "/drip"]) {
      const started = Date.now();
      expect(await failure(fetchTitle(at(path), options({ timeoutMs: 300 }))), path).toBe("timed out");
      expect(Date.now() - started, path).toBeLessThan(1_500);
    }
  });

  it("reads an endless page only to its limit, keeping a title in its head", async () => {
    let sent = 0;
    const endless = (title: string): Handler => (_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.write(title === "" ? "<html><body>" : `<html><head><title>${title}</title></head><body>`);
      const chunk = "x".repeat(16 * 1024);
      const more = () => {
        while (!res.destroyed && res.write(chunk)) sent += chunk.length;
        if (!res.destroyed) res.once("drain", more);
      };
      more();
    };
    routes.set("/endless", endless("Endless"));
    routes.set("/endless-untitled", endless(""));
    expect(await fetchTitle(at("/endless"), options({ maxBytes: 64 * 1024 }))).toBe("Endless");
    expect(await failure(fetchTitle(at("/endless-untitled"), options({ maxBytes: 64 * 1024 })))).toBe("no title");
    expect(MAX_BYTES).toBe(512 * 1024);
  });

  it("counts the limit after decompression, so a small file that unpacks to gigabytes stops at the limit", async () => {
    // 64 MB of spaces packs into about 64 KB; the title after them is never reached.
    const bomb = zlib.gzipSync(Buffer.concat([Buffer.from("<html><body>"), Buffer.alloc(64 * 1024 * 1024, " "), Buffer.from("<title>Past the limit</title>")]));
    routes.set("/bomb", page(bomb, { "content-type": "text/html", "content-encoding": "gzip" }));
    const before = process.memoryUsage().arrayBuffers;
    expect(await failure(fetchTitle(at("/bomb"), options({ maxBytes: 128 * 1024 })))).toBe("no title");
    expect(process.memoryUsage().arrayBuffers - before).toBeLessThan(32 * 1024 * 1024);
  });

  it("reads a title whose characters fall across the body's chunks", async () => {
    routes.set("/split", (_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      const body = Buffer.from(html("日本語のページ"));
      let i = 0;
      const next = () => {
        if (i >= body.length) return void res.end();
        res.write(body.subarray(i, i + 1));
        i++;
        setImmediate(next);
      };
      next();
    });
    expect(await fetchTitle(at("/split"), options())).toBe("日本語のページ");
  });

  it("looks a name up with the system's DNS servers within the time left, and finds nothing for a reserved name", async () => {
    const answers = await lookUp("nothing.invalid", new AbortController().signal, 1_000);
    expect(answers).toEqual([]);
    const aborted = new AbortController();
    const pending = lookUp("slow.invalid", aborted.signal, 5_000);
    aborted.abort();
    expect(await pending).toEqual([]);
  });
});
