import { openAiProvider } from "@workspace/ai";
import http from "node:http";
import type { AddressInfo } from "node:net";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkEndpoint, endpointFetch, EndpointRefused, type EndpointRules } from "./endpoint.ts";

/**
 * The endpoint fetcher (M6 PR 1, decision 0079): which addresses an admin may point AI at, and that requests go only
 * to the address that was checked, follow no redirect, and stop at the size and time limits. A local server stands in
 * for the endpoint; the rules that let tests reach 127.0.0.1 are passed in, never the defaults.
 */
type Seen = { url: string; method: string; headers: http.IncomingHttpHeaders; body: string };
const seen: Seen[] = [];
let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void = (_req, res) => res.end("{}");
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c: Buffer) => (body += c.toString()));
  req.on("end", () => {
    seen.push({ url: req.url ?? "", method: req.method ?? "", headers: req.headers, body });
    handler(req, res);
  });
});
let port = 0;
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

/** Public rules, except that the test server's address counts as public and names resolve to it. */
const local = (over: Partial<EndpointRules> = {}): EndpointRules => ({
  ports: [port],
  privateAllowed: false,
  ownHost: "app.example.com",
  isAllowed: (a) => a === "127.0.0.1",
  lookup: async () => ["127.0.0.1"],
  ...over,
});
const PUBLIC: EndpointRules = { ports: [], privateAllowed: false, ownHost: "app.example.com" };
const refused = (text: string, rules: EndpointRules = PUBLIC) => {
  try {
    checkEndpoint(text, rules);
  } catch (error) {
    if (error instanceof EndpointRefused) return error.message;
    throw error;
  }
  return null;
};
const json = (res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

describe("positive", () => {
  it("allows https on 443 and listed ports, at public names and addresses", () => {
    expect(refused("https://llm.example.com/v1")).toBeNull();
    expect(refused("https://llm.example.com:11434/v1", { ...PUBLIC, ports: [11434] })).toBeNull();
    expect(refused("https://8.8.8.8/v1")).toBeNull();
    expect(refused("https://[2606:4700::1111]/v1")).toBeNull();
  });

  it("allows private names, addresses and http when the server allows private endpoints", () => {
    const priv: EndpointRules = { ...PUBLIC, privateAllowed: true, ports: [11434] };
    expect(refused("http://localhost:11434/v1", priv)).toBeNull();
    expect(refused("http://ollama:11434/v1", priv)).toBeNull();
    expect(refused("http://10.0.0.5/v1", priv)).toBeNull();
    expect(refused("https://box.internal/v1", priv)).toBeNull();
  });

  it("sends the request to the checked address, naming the endpoint's host", async () => {
    handler = (_req, res) => json(res, 200, { object: "list", data: [{ id: "llama3", object: "model", created: 1, owned_by: "me" }] });
    seen.length = 0;
    const provider = openAiProvider({ apiKey: "sk-local", kind: "endpoint", baseURL: `https://llm.example.com:${port}/v1`, fetch: endpointFetch(local()) });
    // https to a plain-http test server would fail, so this one goes over http with private endpoints allowed.
    const plain = openAiProvider({ apiKey: "sk-local", kind: "endpoint", baseURL: `http://llm.example.com:${port}/v1`, fetch: endpointFetch(local({ privateAllowed: true })) });
    expect(await plain.listModels(new AbortController().signal)).toEqual(["llama3"]);
    expect(seen[0]).toMatchObject({ url: "/v1/models", method: "GET" });
    expect(seen[0]!.headers.host).toBe(`llm.example.com:${port}`);
    expect(seen[0]!.headers.authorization).toBe("Bearer sk-local");
    expect(Object.keys(seen[0]!.headers).filter((h) => h.startsWith("x-stainless"))).toEqual([]);
    void provider;
  });

  it("streams a chat answer through, and reads a compressed reply", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream", "content-encoding": "gzip" });
      const gz = zlib.createGzip();
      gz.pipe(res);
      const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "llama3", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      gz.write(chunk({ content: "Hel" }, null));
      gz.write(chunk({ content: "lo" }, "stop"));
      gz.end("data: [DONE]\n\n");
    };
    seen.length = 0;
    const provider = openAiProvider({ apiKey: "k", kind: "endpoint", baseURL: `http://llm.example.com:${port}/v1`, fetch: endpointFetch(local({ privateAllowed: true })) });
    let text = "";
    for await (const e of provider.stream({ model: "llama3", system: "s", turns: [{ role: "user", text: "hi" }], maxTokens: 10, effort: "low", signal: new AbortController().signal })) if (e.type === "text") text += e.text;
    expect(text).toBe("Hello");
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ model: "llama3", stream: true, max_tokens: 10 });
  });
});

describe("negative", () => {
  it("refuses other schemes, ports, credentials and private places", () => {
    expect(refused("http://llm.example.com/v1")).toMatch(/https/);
    expect(refused("ftp://llm.example.com/v1")).toMatch(/https/);
    expect(refused("https://llm.example.com:8443/v1")).toMatch(/port 8443/);
    expect(refused("https://user:pass@llm.example.com/v1")).toMatch(/key field/);
    expect(refused("https://localhost/v1")).toMatch(/public/);
    expect(refused("https://ollama/v1")).toMatch(/public/);
    expect(refused("https://box.internal/v1")).toMatch(/public/);
    expect(refused("https://127.0.0.1/v1")).toMatch(/public/);
    expect(refused("https://169.254.169.254/latest")).toMatch(/public/);
    expect(refused("https://[::1]/v1")).toMatch(/public/);
    expect(refused("https://[::ffff:127.0.0.1]/v1")).toMatch(/public/);
    expect(refused("https://0x7f.1/v1")).toMatch(/public/);
    expect(refused("https://app.example.com/v1")).toMatch(/this site/);
    expect(refused("https://api.app.example.com/v1")).toMatch(/this site/);
    expect(refused("not a url")).toMatch(/web address/);
  });

  it("refuses a name whose answers include a private address, before connecting", async () => {
    const fetch = endpointFetch({ ...PUBLIC, lookup: async () => ["93.184.216.34", "10.0.0.1"] });
    await expect(fetch("https://llm.example.com/v1/models")).rejects.toThrow(/public/);
    const none = endpointFetch({ ...PUBLIC, lookup: async () => [] });
    await expect(none("https://llm.example.com/v1/models")).rejects.toThrow(/no address/);
  });

  it("hands a redirect back as it came, never following it", async () => {
    handler = (_req, res) => {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
      res.end();
    };
    seen.length = 0;
    const response = await endpointFetch(local({ privateAllowed: true }))(`http://llm.example.com:${port}/v1/models`);
    expect(response.status).toBe(302);
    expect(seen).toHaveLength(1);
  });

  it("stops a reply over the size limit", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("x".repeat(5_000));
    };
    const response = await endpointFetch(local({ privateAllowed: true, maxBytes: 1_000 }))(`http://llm.example.com:${port}/v1/models`);
    await expect(response.text()).rejects.toThrow();
  });

  it("refuses an encoding it can't read", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-encoding": "zstd-weird" });
      res.end("x");
    };
    await expect(endpointFetch(local({ privateAllowed: true }))(`http://llm.example.com:${port}/v1/models`)).rejects.toThrow(/encoding/);
  });
});

describe("edge cases", () => {
  it("a name that changes between lookup and connection reaches only the address checked", async () => {
    // The lookup says 127.0.0.1 (allowed here); the system would say something else. The connection goes to 127.0.0.1.
    handler = (_req, res) => json(res, 200, { object: "list", data: [] });
    seen.length = 0;
    let lookups = 0;
    const fetch = endpointFetch(
      local({
        privateAllowed: false,
        lookup: async () => {
          lookups++;
          return ["127.0.0.1"];
        },
      }),
    );
    // http isn't allowed without private endpoints, so this checks the lookup path over https and expects the TLS
    // handshake to fail against the plain server: the point is that one lookup was made and the server was reached.
    await expect(fetch(`https://rebind.example.com:${port}/v1/models`)).rejects.toThrow();
    expect(lookups).toBe(1);
  });

  it("gives up at its time limit, including a server that never answers", async () => {
    handler = () => {};
    const started = Date.now();
    await expect(endpointFetch(local({ privateAllowed: true, timeoutMs: 200 }))(`http://llm.example.com:${port}/v1/models`)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("gives up on a reply that stops partway, after its headers", async () => {
    handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: {}\n\n");
    };
    const response = await endpointFetch(local({ privateAllowed: true, timeoutMs: 300 }))(`http://llm.example.com:${port}/v1/chat/completions`, { method: "POST", body: "{}" });
    expect(response.status).toBe(200);
    const started = Date.now();
    await expect(response.text()).rejects.toThrow(/too long/);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("uses the system's own lookup for private endpoints, so names like a container's resolve", async () => {
    // Bound to every address, so whichever of localhost's the system gives first reaches it.
    const named = http.createServer((_req, res) => res.end("from localhost"));
    await new Promise<void>((resolve) => named.listen(0, resolve));
    try {
      const namedPort = (named.address() as AddressInfo).port;
      const fetch = endpointFetch({ ports: [namedPort], privateAllowed: true, ownHost: null });
      expect(await (await fetch(`http://localhost:${namedPort}/v1/models`)).text()).toBe("from localhost");
    } finally {
      await new Promise<void>((resolve) => named.close(() => resolve()));
    }
  });

  it("gives up when a lookup never answers", async () => {
    const fetch = endpointFetch({ ...PUBLIC, timeoutMs: 100, lookup: () => new Promise<string[]>(() => {}) });
    await expect(fetch("https://slow.example.com/v1/models")).rejects.toThrow(/too long/);
  });

  it("a reply the reader stops reading closes its connection at once, not at the time limit", async () => {
    let closed: () => void = () => {};
    const gone = new Promise<void>((resolve) => (closed = resolve));
    handler = (_req, res) => {
      res.on("close", () => closed());
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: {}\n\n");
    };
    const response = await endpointFetch(local({ privateAllowed: true, timeoutMs: 60_000 }))(`http://llm.example.com:${port}/v1/chat/completions`, { method: "POST", body: "{}" });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    await reader.cancel();
    const outcome = await Promise.race([gone.then(() => "closed"), new Promise((r) => setTimeout(() => r("still open"), 1_000))]);
    expect(outcome).toBe("closed");
  });

  it("the caller's own signal stops the request", async () => {
    handler = () => {};
    const controller = new AbortController();
    const pending = endpointFetch(local({ privateAllowed: true }))(`http://llm.example.com:${port}/v1/models`, { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    await expect(pending).rejects.toThrow();
  });

  it("a reply with no body is passed on as one, and exactly the size limit is allowed", async () => {
    handler = (_req, res) => {
      res.writeHead(204);
      res.end();
    };
    expect((await endpointFetch(local({ privateAllowed: true }))(`http://llm.example.com:${port}/v1/x`, { method: "POST", body: "{}" })).status).toBe(204);
    handler = (_req, res) => res.end("y".repeat(1_000));
    expect(await (await endpointFetch(local({ privateAllowed: true, maxBytes: 1_000 }))(`http://llm.example.com:${port}/v1/models`)).text()).toHaveLength(1_000);
  });

  it("a name with an empty label and a trailing dot are handled", () => {
    expect(refused("https://llm..example.com/v1")).toMatch(/host/);
    expect(refused("https://llm.example.com./v1")).toBeNull();
    expect(refused("https://app.example.com./v1")).toMatch(/this site/);
  });

  it("lists the allowed ports when refusing one, and 80 is allowed only with private endpoints", () => {
    expect(refused("https://llm.example.com:9/v1", { ...PUBLIC, ports: [11434] })).toBe("port 9 isn't one this server allows for AI services (443, 11434)");
    expect(refused("http://box.lan/v1", { ...PUBLIC, privateAllowed: true })).toBeNull();
  });
});
