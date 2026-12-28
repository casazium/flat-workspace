import { lookup as systemLookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { Readable, Transform } from "node:stream";
import zlib from "node:zlib";
import { isPublicAddress, LOCAL_SUFFIXES } from "../previews/address.ts";
import { lookUp } from "../previews/fetch.ts";

/**
 * The fetcher for a workspace's own OpenAI-compatible endpoint (docs/design/m6-ai-mcp.md, "Where the model runs";
 * decision 0079), given to the `openai` SDK as its `fetch`. An admin typed the address, and our server sends requests
 * to it, so it must never reach our database, the host's own services or a cloud's metadata service:
 *
 * - https on 443 or a port whoever runs the server lists (AI_ENDPOINT_PORTS); no user name or password in it.
 * - Public addresses only, unless AI_PRIVATE_ENDPOINTS=on on a self-hosted install, which also allows http.
 * - The name is looked up once and every answer checked; the connection goes to an answer that was checked, never to a
 *   second lookup, so a name that changes between the check and the connection reaches nothing the check refused.
 * - No redirect is followed: the SDK gets it as it came, and fails.
 * - One clock for everything, three minutes, or ten for chat (decision 0173); at most 2 MB of reply, counted after decompression.
 * - A connection of its own, no proxy from the environment, and none of the SDK's headers that describe our machine.
 */
export const ENDPOINT_TIMEOUT_MS = 180_000;
export const ENDPOINT_MAX_BYTES = 2 * 1024 * 1024;

export type EndpointRules = {
  /** Ports allowed beside 443 (and 80 for http where private addresses are). */
  readonly ports: readonly number[];
  readonly privateAllowed: boolean;
  /** Our own site's host name, never an endpoint. */
  readonly ownHost: string | null;
  /** Tests only: which IP addresses count as allowed when private ones aren't. */
  readonly isAllowed?: (address: string) => boolean;
  /** Tests only: how names are looked up. */
  readonly lookup?: (host: string, signal: AbortSignal, timeoutMs: number) => Promise<string[]>;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
};

export class EndpointRefused extends Error {
  override name = "EndpointRefused";
}

type Target = { url: URL; host: string; port: number; literal: boolean };

const hostOf = (url: URL) => url.hostname.replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "").toLowerCase();

/** The endpoint's address if it may be used, or why not, in words for the admin who typed it. */
export function checkEndpoint(text: string, rules: EndpointRules): Target {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new EndpointRefused("the service must be a web address, such as https://llm.example.com/v1");
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && rules.privateAllowed)) throw new EndpointRefused(rules.privateAllowed ? "the service must be an http or https address" : "the service must be an https address");
  if (url.username !== "" || url.password !== "") throw new EndpointRefused("put the service's key in the key field, not in its address");
  const port = url.port === "" ? (url.protocol === "https:" ? 443 : 80) : Number(url.port);
  const allowed = new Set([443, ...rules.ports, ...(rules.privateAllowed ? [80] : [])]);
  if (!allowed.has(port)) throw new EndpointRefused(`port ${port} isn't one this server allows for AI services (${[...allowed].sort((a, b) => a - b).join(", ")})`);
  const host = hostOf(url);
  if (host === "" || host.split(".").includes("")) throw new EndpointRefused("the service's address has no host name");
  const isAllowed = rules.isAllowed ?? isPublicAddress;
  if (isIP(host) !== 0) {
    if (!rules.privateAllowed && !isAllowed(host)) throw new EndpointRefused("the service must be on a public address");
    return { url, host, port, literal: true };
  }
  if (rules.ownHost !== null && (host === rules.ownHost || host.endsWith(`.${rules.ownHost}`))) throw new EndpointRefused("the service can't be this site");
  if (!rules.privateAllowed && (!host.includes(".") || host === "localhost" || LOCAL_SUFFIXES.some((s) => host.endsWith(s)))) throw new EndpointRefused("the service must be on a public address");
  return { url, host, port, literal: false };
}

/** The system's lookup, hosts file and a container's own names included: for private endpoints only. */
async function lookUpPrivate(host: string): Promise<string[]> {
  return (await systemLookup(host, { all: true, verbatim: true })).map((a) => a.address);
}

/** `promise`, or a rejection once `signal` aborts: a lookup that never answers can't hold the request. */
function within<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new EndpointRefused("the service took too long"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

async function addressOf(target: Target, rules: EndpointRules, signal: AbortSignal, timeoutMs: number): Promise<string> {
  if (target.literal) return target.host;
  const lookup = rules.lookup ?? (rules.privateAllowed ? lookUpPrivate : lookUp);
  const answers = await within(lookup(target.host, signal, timeoutMs), signal);
  if (answers.length === 0) throw new EndpointRefused("the service's name has no address");
  const isAllowed = rules.isAllowed ?? isPublicAddress;
  // One refused answer refuses the name: we can't tell which a server would pick.
  if (!answers.every((a) => isIP(a) !== 0 && (rules.privateAllowed || isAllowed(a)))) throw new EndpointRefused("the service must be on a public address");
  return answers.find((a) => isIP(a) === 4) ?? answers[0]!;
}

/** Headers the SDK sets that describe our machine, or that we set ourselves. */
const DROPPED = new Set(["host", "connection", "content-length", "accept-encoding", "transfer-encoding", "keep-alive"]);

function decoderFor(encoding: string): Transform | null | undefined {
  if (encoding === "gzip" || encoding === "x-gzip") return zlib.createGunzip();
  if (encoding === "deflate") return zlib.createInflate();
  if (encoding === "br") return zlib.createBrotliDecompress();
  if (encoding === "identity" || encoding === "") return null;
  return undefined;
}

/** Passes at most `max` bytes, then fails the stream. */
function limit(max: number): Transform {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > max) return done(new EndpointRefused(`the service's reply was over ${max} bytes`));
      done(null, chunk);
    },
  });
}

/** A `fetch` that only ever reaches endpoints the rules allow. */
export function endpointFetch(rules: EndpointRules): typeof fetch {
  const timeoutMs = rules.timeoutMs ?? ENDPOINT_TIMEOUT_MS;
  const maxBytes = rules.maxBytes ?? ENDPOINT_MAX_BYTES;
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const asked = new Request(input, init);
    const target = checkEndpoint(asked.url, rules);
    const clock = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([clock, init.signal]) : clock;
    const deadline = Date.now() + timeoutMs;
    const address = await addressOf(target, rules, signal, Math.max(1, deadline - Date.now()));
    const body = asked.method === "GET" || asked.method === "HEAD" ? null : Buffer.from(await asked.arrayBuffer());
    const headers: Record<string, string> = { "accept-encoding": "gzip, deflate, br", connection: "close" };
    asked.headers.forEach((value, name) => {
      if (!DROPPED.has(name) && !name.startsWith("x-stainless-")) headers[name] = value;
    });
    if (body !== null) headers["content-length"] = String(body.length);
    const secure = target.url.protocol === "https:";
    const family = isIP(address);
    const pinned: LookupFunction = (_host, options, done) => {
      if (typeof options === "object" && options.all === true) (done as unknown as (e: null, all: Array<{ address: string; family: number }>) => void)(null, [{ address, family }]);
      else done(null, address, family);
    };
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = (secure ? https : http).request(
        {
          host: target.host,
          port: target.port,
          path: `${target.url.pathname}${target.url.search}`,
          method: asked.method,
          headers,
          agent: secure ? new https.Agent({ keepAlive: false, maxSockets: 1 }) : new http.Agent({ keepAlive: false, maxSockets: 1 }),
          lookup: pinned,
          signal,
          ...(secure && !target.literal ? { servername: target.host } : {}),
        },
        resolve,
      );
      req.on("error", reject);
      req.end(body ?? undefined);
    });
    const decoder = decoderFor(String(response.headers["content-encoding"] ?? "identity").trim().toLowerCase());
    if (decoder === undefined) {
      response.destroy();
      throw new EndpointRefused("the service's reply was in an encoding we don't read");
    }
    const limited = limit(maxBytes);
    const onAbort = () => {
      response.destroy(new EndpointRefused("the service took too long"));
      limited.destroy(new EndpointRefused("the service took too long"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const stream = decoder === null ? response.pipe(limited) : response.pipe(decoder).pipe(limited);
    // Errors from the response or the decoder end the stream the SDK reads, rather than going unseen.
    response.on("error", (e) => limited.destroy(e));
    decoder?.on("error", (e) => limited.destroy(e));
    // However the stream the SDK reads ends (finished, over the limit, or cancelled by the SDK), the socket and the
    // decoder behind it go too, rather than waiting for the clock: `pipe` doesn't pass a destroy back upstream.
    limited.on("close", () => {
      signal.removeEventListener("abort", onAbort);
      decoder?.destroy();
      response.destroy();
    });
    const out = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      if (value === undefined || name === "content-encoding" || name === "content-length") continue;
      for (const one of Array.isArray(value) ? value : [value]) out.append(name, one);
    }
    const status = response.statusCode ?? 502;
    // A body isn't allowed on these statuses; a redirect is handed back as it came, never followed.
    const empty = status === 204 || status === 304 || asked.method === "HEAD";
    if (empty) response.destroy();
    return new Response(empty ? null : (Readable.toWeb(stream) as ReadableStream<Uint8Array>), { status, headers: out });
  }) as typeof fetch;
}
