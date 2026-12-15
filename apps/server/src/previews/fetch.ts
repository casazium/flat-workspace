import { Resolver } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { isIP } from "node:net";
import { addAbortSignal, pipeline, type Readable } from "node:stream";
import zlib from "node:zlib";
import { checkUrl, DEFAULT_RULES, type AddressRules, type Target } from "./address.ts";
import { decode, titleOf } from "./title.ts";

/**
 * Reading the title of a page a member linked to (M1b PR 3; docs/design/m1b-workspace.md, "Link previews"; decision
 * 0074). The address is checked by address.ts; then:
 *
 * - The name is looked up once, by a resolver of our own with a time limit, and every answer checked. The connection
 *   goes to one of those answers, never to a second lookup, so a name that changes between the check and the
 *   connection can't reach anything the check refused. The name is kept for the request and the site's certificate.
 * - Nothing is shared between requests: a connection of its own, no proxy, no cookies, no keep-alive. Nothing sent
 *   names the person, the page or the workspace.
 * - Each of at most MAX_REDIRECTS redirects is checked from the start, its name looked up afresh.
 * - One clock for everything, the lookups included. At most MAX_BYTES of the page are read, counted after
 *   decompression; the title is in its head, so a longer page is read only that far. Only HTML is read.
 */

export const FETCH_TIMEOUT_MS = 5_000;
export const MAX_BYTES = 512 * 1024;
export const MAX_REDIRECTS = 3;
/** Says what asks, and nothing about who. */
export const USER_AGENT = "Mozilla/5.0 (compatible; LinkTitle/1.0; reads the page title only)";

/** Why a title couldn't be read. Kept for tests and the server's own log; a member is only ever told "no title". */
export class PreviewFailed extends Error {
  override name = "PreviewFailed";
  readonly reason: string;
  constructor(reason: string) {
    super(`link preview failed: ${reason}`);
    this.reason = reason;
  }
}

export type Lookup = (host: string, signal: AbortSignal, timeoutMs: number) => Promise<string[]>;

export type FetchOptions = {
  readonly rules?: AddressRules;
  readonly lookup?: Lookup;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
};

/** A name's IPv4 and IPv6 addresses, from the system's DNS servers but not its hosts file, within the time left. */
export const lookUp: Lookup = async (host, signal, timeoutMs) => {
  const resolver = new Resolver({ timeout: timeoutMs, tries: 1 });
  const cancel = () => resolver.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    return answers.flatMap((a) => (a.status === "fulfilled" ? a.value : []));
  } finally {
    signal.removeEventListener("abort", cancel);
  }
};

/** `promise`, or a rejection once `signal` aborts, whichever comes first: a lookup that never answers can't hold us. */
function within<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new PreviewFailed("timed out"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** The address to connect to: the name's first answer, if it has answers and every one of them is allowed. */
async function addressOf(target: Target, rules: AddressRules, lookup: Lookup, signal: AbortSignal, timeoutMs: number): Promise<string> {
  if (target.literal) return target.host;
  const answers = await within(lookup(target.host, signal, timeoutMs), signal);
  if (answers.length === 0) throw new PreviewFailed("no address");
  // One refused answer refuses the name: a server picking among them can't be told which to use.
  if (!answers.every((a) => isIP(a) !== 0 && rules.isAllowed(a))) throw new PreviewFailed("address not public");
  return answers.find((a) => isIP(a) === 4) ?? answers[0]!;
}

/** Sends the request to `address`, naming `target.host`; resolves with the response's head. */
function request(target: Target, address: string, signal: AbortSignal, accept = "text/html,application/xhtml+xml;q=0.9", userAgent = USER_AGENT): Promise<http.IncomingMessage> {
  const secure = target.url.protocol === "https:";
  const family = isIP(address);
  // Asked for the name, answers the address already checked, never looking it up again.
  const pinned: LookupFunction = (_host, options, done) => {
    if (typeof options === "object" && options.all === true) (done as unknown as (e: null, all: Array<{ address: string; family: number }>) => void)(null, [{ address, family }]);
    else done(null, address, family);
  };
  const options: https.RequestOptions = {
    host: target.host,
    port: target.port,
    path: `${target.url.pathname}${target.url.search}`,
    method: "GET",
    headers: { "user-agent": userAgent, accept, "accept-encoding": "gzip, deflate, br", connection: "close" },
    // An agent of its own, so no connection is shared and no proxy from the environment is used.
    agent: secure ? new https.Agent({ keepAlive: false, maxSockets: 1 }) : new http.Agent({ keepAlive: false, maxSockets: 1 }),
    lookup: pinned,
    signal,
    ...(secure && !target.literal ? { servername: target.host } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request(options, resolve);
    req.on("error", reject);
    req.end();
  });
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const HTML = new Set(["text/html", "application/xhtml+xml"]);

/** The body as bytes, decompressed, up to `maxBytes`. */
async function readBody(response: http.IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
  const encoding = String(response.headers["content-encoding"] ?? "identity").trim().toLowerCase();
  const decoder =
    encoding === "gzip" || encoding === "x-gzip"
      ? zlib.createGunzip()
      : encoding === "deflate"
        ? zlib.createInflate()
        : encoding === "br"
          ? zlib.createBrotliDecompress()
          : encoding === "identity" || encoding === ""
            ? null
            : undefined;
  if (decoder === undefined) throw new PreviewFailed("unknown encoding");
  const body: Readable = decoder === null ? response : pipeline(response, decoder, () => {});
  addAbortSignal(signal, body);
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of body as AsyncIterable<Buffer>) {
      const room = maxBytes - size;
      chunks.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      size += Math.min(chunk.length, room);
      if (size >= maxBytes) break;
    }
  } finally {
    response.destroy();
    body.destroy();
  }
  return Buffer.concat(chunks);
}

/** The title of the page at `address`, or PreviewFailed with why not. */
export async function fetchTitle(address: string, { rules = DEFAULT_RULES, lookup = lookUp, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = MAX_BYTES }: FetchOptions = {}): Promise<string> {
  const signal = AbortSignal.timeout(timeoutMs);
  const deadline = Date.now() + timeoutMs;
  try {
    let target = checkUrl(address, rules);
    for (let redirects = 0; ; redirects++) {
      if (target === null) throw new PreviewFailed(redirects === 0 ? "address refused" : "redirect refused");
      const connectTo = await addressOf(target, rules, lookup, signal, Math.max(1, deadline - Date.now()));
      const response = await request(target, connectTo, signal);
      const status = response.statusCode ?? 0;
      if (REDIRECTS.has(status)) {
        const location = response.headers.location;
        response.destroy();
        if (location === undefined) throw new PreviewFailed("redirect without location");
        if (redirects === MAX_REDIRECTS) throw new PreviewFailed("too many redirects");
        let next: string;
        try {
          next = new URL(location, target.url).href;
        } catch {
          throw new PreviewFailed("redirect refused");
        }
        target = checkUrl(next, rules);
        continue;
      }
      if (status < 200 || status > 299) {
        response.destroy();
        throw new PreviewFailed(`status ${status}`);
      }
      const type = String(response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
      if (!HTML.has(type)) {
        response.destroy();
        throw new PreviewFailed("not html");
      }
      const title = titleOf(decode(await readBody(response, maxBytes, signal), response.headers["content-type"]));
      if (title === null) throw new PreviewFailed("no title");
      return title;
    }
  } catch (error) {
    if (error instanceof PreviewFailed) throw error;
    throw new PreviewFailed(signal.aborted ? "timed out" : error instanceof Error ? (((error as { code?: string }).code ?? error.name) as string) : "error");
  }
}

/** Says what asks, and nothing about who. */
export const JSON_USER_AGENT = "Mozilla/5.0 (compatible; ClientMetadata/1.0; reads an OAuth client's metadata document)";
export const JSON_MAX_BYTES = 64 * 1024;
/** https on its usual port only: a client's metadata document (decision 0085). */
export const JSON_RULES: AddressRules = { ports: { "https:": "443" }, isAllowed: DEFAULT_RULES.isAllowed, ownHost: null };

/**
 * A JSON document and how long it may be kept (its Cache-Control max-age, in seconds, or null), or PreviewFailed with
 * why not: an OAuth client's metadata document (M6 PR 4a; decision 0085). Checked as fetchTitle checks an address, but
 * **no redirect is followed**: an open redirect on a client's own site would otherwise serve anyone's document under
 * that site's address. Only application/json (or a +json type), at most JSON_MAX_BYTES, read whole or refused.
 */
export async function fetchJson(
  address: string,
  { rules = JSON_RULES, lookup = lookUp, timeoutMs = FETCH_TIMEOUT_MS, maxBytes = JSON_MAX_BYTES }: FetchOptions = {},
): Promise<{ value: unknown; maxAgeS: number | null }> {
  const signal = AbortSignal.timeout(timeoutMs);
  const deadline = Date.now() + timeoutMs;
  try {
    const target = checkUrl(address, rules);
    if (target === null) throw new PreviewFailed("address refused");
    const connectTo = await addressOf(target, rules, lookup, signal, Math.max(1, deadline - Date.now()));
    const response = await request(target, connectTo, signal, "application/json", JSON_USER_AGENT);
    const status = response.statusCode ?? 0;
    if (status < 200 || status > 299) {
      response.destroy();
      throw new PreviewFailed(REDIRECTS.has(status) ? "redirect refused" : `status ${status}`);
    }
    const type = String(response.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
    if (type !== "application/json" && !/^application\/[a-z0-9.+-]+\+json$/.test(type)) {
      response.destroy();
      throw new PreviewFailed("not json");
    }
    // One byte more than allowed, to tell a document that fits from one that was cut.
    const bytes = await readBody(response, maxBytes + 1, signal);
    if (bytes.length > maxBytes) throw new PreviewFailed("too large");
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new PreviewFailed("not json");
    }
    return { value, maxAgeS: maxAgeOf(response.headers["cache-control"]) };
  } catch (error) {
    if (error instanceof PreviewFailed) throw error;
    throw new PreviewFailed(signal.aborted ? "timed out" : error instanceof Error ? (((error as { code?: string }).code ?? error.name) as string) : "error");
  }
}

/** A Cache-Control header's max-age in seconds; 0 for no-store or no-cache; null when it says neither. */
export function maxAgeOf(header: string | string[] | undefined): number | null {
  const text = (Array.isArray(header) ? header.join(",") : (header ?? "")).toLowerCase();
  if (/(^|[,\s])(no-store|no-cache)($|[,\s=])/.test(text)) return 0;
  const m = /(?:^|[,\s])max-age\s*=\s*"?(\d{1,10})"?/.exec(text);
  return m === null ? null : Number(m[1]);
}
