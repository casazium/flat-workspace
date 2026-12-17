import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import type pg from "pg";
import { fetchJson, PreviewFailed } from "../previews/fetch.ts";
import { nameOf, TokenRefusal } from "../tokens/tokens.ts";

/**
 * The OAuth clients the MCP server's authorization server knows (M6 PR 4a; decision 0085): those that name themselves
 * by a metadata document's URL, fetched and kept in memory, and those that registered themselves (RFC 7591), stored.
 * Every client is public: no secret, PKCE instead.
 */

export const MAX_REDIRECTS = 10;
export const REDIRECT_MAX = 2_000;
export const CLIENT_ID_MAX = 2_000;
/** A metadata document is kept at least this long, at most a day; a failed fetch a minute. */
export const MIN_KEEP_S = 300;
export const MAX_KEEP_S = 86_400;
export const FAILED_KEEP_S = 60;
/** Metadata documents fetched at once, and a minute, across everyone (decision 0085). */
export const FETCHES_AT_ONCE = 20;
export const FETCHES_PER_MINUTE = 600;
export const CACHE_SIZE = 1_000;
/** Registrations from one address, and in all, per minute. */
export const REGISTER_PER_ADDRESS = 20;
export const REGISTER_IN_ALL = 2_000;

export class OAuthClientError extends Error {
  override name = "OAuthClientError";
}

/** A client as the consent screen and the token endpoint need it. */
export type Client = {
  readonly kind: "metadata" | "registered";
  readonly id: string;
  /** As the client says; fixed on a connection when it is made. */
  readonly name: string;
  readonly redirectUris: readonly string[];
  /** Whether its grant types include refresh_token (M7 PR 6f): without it a connection lasts one access token. */
  readonly refresh: boolean;
};

/**
 * Whether a client's `grant_types` lets it refresh, or a refusal. Absent means both of ours: RFC 7591 §2 would default it
 * to authorization_code alone, but clients that said nothing have had refresh tokens, and MCP clients rely on them
 * (decision 0096). A document may be shared with other servers, so grant types we don't offer are left out ("reject or
 * replace", RFC 7591 §2); authorization_code must be among them.
 */
export function refreshOf(grants: unknown): boolean {
  if (grants === undefined) return true;
  if (!Array.isArray(grants) || !grants.every((g) => typeof g === "string")) throw new OAuthClientError("grant_types must be a list of names");
  if (!grants.includes("authorization_code")) throw new OAuthClientError("grant_types must include authorization_code");
  return grants.includes("refresh_token");
}

const LOOPBACK_IPS = new Set(["127.0.0.1", "[::1]"]);

/**
 * A redirect URI a client may register: https, or http to a loopback host (the spec allows nothing else); no
 * fragment, user info or wildcard; at most REDIRECT_MAX characters. Null when it isn't one.
 */
export function redirectOf(value: unknown): URL | null {
  if (typeof value !== "string" || value.length === 0 || value.length > REDIRECT_MAX) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  // The parser drops an empty "#"; the text must have none at all.
  if (value.includes("#") || url.username !== "" || url.password !== "") return null;
  if (url.protocol === "https:") return url.hostname === "" ? null : url;
  if (url.protocol === "http:" && (LOOPBACK_IPS.has(url.hostname) || url.hostname === "localhost")) return url;
  return null;
}

/**
 * Whether `sent` is one of the client's redirect URIs: the same text, except that a loopback IP literal's port may
 * differ (RFC 8252 §7.3), since a command-line client listens on whatever port is free. `localhost` must match its port
 * too (RFC 8252 §8.3).
 */
export function redirectAllowed(sent: string, registered: readonly string[]): boolean {
  if (registered.includes(sent)) return true;
  const url = redirectOf(sent);
  if (url === null || url.protocol !== "http:" || !LOOPBACK_IPS.has(url.hostname)) return false;
  const portless = (u: URL) => `${u.protocol}//${u.hostname}${u.pathname}${u.search}`;
  return registered.some((r) => {
    const other = redirectOf(r);
    return other !== null && other.protocol === "http:" && other.hostname === url.hostname && portless(other) === portless(url);
  });
}

/** Whether a redirect goes to the person's own computer. */
export const isLoopback = (redirect: string): boolean => {
  const url = redirectOf(redirect);
  return url !== null && url.protocol === "http:";
};

/**
 * Whether `id` names a client by its metadata document (the draft's rules): https on its usual port, a path, no
 * fragment, no user info and no "." or ".." segments, written as the URL parser writes it back, since the document
 * must give the same text.
 */
export function isMetadataId(id: string): boolean {
  if (id.length > CLIENT_ID_MAX || !id.startsWith("https://")) return false;
  let url: URL;
  try {
    url = new URL(id);
  } catch {
    return false;
  }
  if (url.href !== id || url.hash !== "" || id.includes("#") || url.username !== "" || url.password !== "" || url.port !== "") return false;
  if (url.pathname === "/" || url.pathname === "") return false;
  const raw = id.slice(id.indexOf("/", "https://".length));
  return !raw.split(/[/?]/)[0]!.split("/").some((s) => s === "." || s === ".." || s.toLowerCase() === "%2e" || s.toLowerCase() === "%2e%2e");
}

/** A client's name as the tokens take one, or a refusal naming the client. */
function clientName(value: unknown): string {
  try {
    return nameOf(typeof value === "string" ? [...value.trim()].slice(0, 100).join("").trim() : value);
  } catch {
    throw new OAuthClientError("the app's name is missing or has characters it can't have");
  }
}

function redirectsOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REDIRECTS) throw new OAuthClientError(`an app has 1 to ${MAX_REDIRECTS} redirect addresses`);
  for (const r of value) if (redirectOf(r) === null) throw new OAuthClientError("a redirect address must be https, or http to this computer (127.0.0.1, [::1] or localhost), with no fragment");
  return [...(value as string[])];
}

/** A metadata document's client, or a refusal: its client_id is the URL exactly, and it is a public client. */
export function clientOfDocument(url: string, doc: unknown): Client {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new OAuthClientError("not a document");
  const d = doc as Record<string, unknown>;
  if (d["client_id"] !== url) throw new OAuthClientError("its client_id isn't its address");
  const method = d["token_endpoint_auth_method"];
  if (method !== undefined && method !== "none") throw new OAuthClientError("only public clients are supported");
  return { kind: "metadata", id: url, name: clientName(d["client_name"]), redirectUris: redirectsOf(d["redirect_uris"]), refresh: refreshOf(d["grant_types"]) };
}

type Kept = { readonly until: number; readonly client: Client | null };
export type Fetch = typeof fetchJson;

/** Metadata documents, kept in memory: the least recently used dropped beyond CACHE_SIZE; one fetch per URL at a time. */
export class MetadataClients {
  readonly #kept = new Map<string, Kept>();
  readonly #fetching = new Map<string, Promise<Client | null>>();
  readonly #fetch: Fetch;
  readonly #now: () => number;
  readonly #failed: (url: string, reason: string) => void;
  readonly #limits: { atOnce: number; perMinute: number };
  #minute = { at: -1, count: 0 };

  constructor(
    fetch: Fetch = fetchJson,
    now: () => number = Date.now,
    failed: (url: string, reason: string) => void = () => undefined,
    /** Fetches at once and a minute, across everyone: past either, a document isn't fetched, and nothing is kept. */
    limits = { atOnce: FETCHES_AT_ONCE, perMinute: FETCHES_PER_MINUTE },
  ) {
    this.#fetch = fetch;
    this.#now = now;
    this.#failed = failed;
    this.#limits = limits;
  }

  get size(): number {
    return this.#kept.size;
  }

  /** The client, or null when its document couldn't be read or isn't right: every failure is the same to a caller. */
  async get(url: string): Promise<Client | null> {
    const kept = this.#kept.get(url);
    if (kept !== undefined && kept.until > this.#now()) {
      this.#kept.delete(url);
      this.#kept.set(url, kept);
      return kept.client;
    }
    const running = this.#fetching.get(url);
    if (running !== undefined) return running;
    const minute = Math.floor(this.#now() / 60_000);
    if (this.#minute.at !== minute) this.#minute = { at: minute, count: 0 };
    if (this.#fetching.size >= this.#limits.atOnce || this.#minute.count >= this.#limits.perMinute) {
      this.#failed(url, "too many fetches just now");
      return null;
    }
    this.#minute.count++;
    const fetching = this.#read(url).finally(() => this.#fetching.delete(url));
    this.#fetching.set(url, fetching);
    return fetching;
  }

  async #read(url: string): Promise<Client | null> {
    let client: Client | null = null;
    let keepS = FAILED_KEEP_S;
    try {
      const { value, maxAgeS } = await this.#fetch(url);
      client = clientOfDocument(url, value);
      keepS = Math.min(MAX_KEEP_S, Math.max(MIN_KEEP_S, maxAgeS ?? 0));
    } catch (error) {
      this.#failed(url, error instanceof PreviewFailed ? error.reason : error instanceof OAuthClientError ? error.message : "error");
    }
    this.#kept.delete(url);
    this.#kept.set(url, { until: this.#now() + keepS * 1000, client });
    while (this.#kept.size > CACHE_SIZE) this.#kept.delete(this.#kept.keys().next().value!);
    return client;
  }
}

/** The client a client_id names, or null when there is none it could be. */
export async function findClient(pool: pg.Pool, documents: MetadataClients, id: unknown): Promise<Client | null> {
  if (typeof id !== "string" || id.length === 0 || id.length > CLIENT_ID_MAX) return null;
  if (isMetadataId(id)) return documents.get(id);
  if (!/^cli_[A-Za-z0-9_-]{16,64}$/.test(id)) return null;
  const { rows } = await pool.query<{ name: string; redirect_uris: string[]; grant_types: string[] }>("SELECT name, redirect_uris, grant_types FROM app.oauth_client WHERE id = $1", [id]);
  const r = rows[0];
  return r === undefined ? null : { kind: "registered", id, name: r.name, redirectUris: r.redirect_uris, refresh: r.grant_types.includes("refresh_token") };
}

/** Where a registration came from, for its limit: an IPv4 address, or an IPv6 address's first 64 bits. */
export function addressKey(ip: string): string {
  // An IPv4 address written as IPv6 is that IPv4 address, not one /64 shared by every IPv4 client.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped !== null) return mapped[1]!;
  if (isIP(ip) !== 6) return ip.slice(0, 64) || "unknown";
  const [head, tail = ""] = ip.toLowerCase().split("::");
  const left = head === "" ? [] : head!.split(":");
  const right = tail === "" ? [] : tail.split(":");
  const groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

export type Registered = {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  grant_types: string[];
  response_types: string[];
  token_endpoint_auth_method: "none";
};

const GRANT_TYPES = ["authorization_code", "refresh_token"];

/** Registers a client (RFC 7591), within the limits, or refuses with RFC 7591's error codes. */
export async function register(pool: pg.Pool, body: unknown, ip: string, now = new Date()): Promise<Registered> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new RegistrationError("invalid_client_metadata", "send the app's metadata as a JSON object");
  const b = body as Record<string, unknown>;
  let redirects: string[];
  let name: string;
  try {
    redirects = redirectsOf(b["redirect_uris"]);
    name = clientName(b["client_name"]);
  } catch (error) {
    throw new RegistrationError(b["redirect_uris"] === undefined || (error as Error).message.startsWith("a redirect") || (error as Error).message.startsWith("an app has") ? "invalid_redirect_uri" : "invalid_client_metadata", (error as Error).message);
  }
  const method = b["token_endpoint_auth_method"];
  if (method !== undefined && method !== "none") throw new RegistrationError("invalid_client_metadata", "only public clients are supported: token_endpoint_auth_method is none");
  const grants = b["grant_types"] ?? ["authorization_code", "refresh_token"];
  if (!Array.isArray(grants) || grants.length === 0 || !grants.every((g) => GRANT_TYPES.includes(g as string)) || !grants.includes("authorization_code")) {
    throw new RegistrationError("invalid_client_metadata", "grant_types are authorization_code and, optionally, refresh_token");
  }
  const responses = b["response_types"] ?? ["code"];
  if (!Array.isArray(responses) || responses.length !== 1 || responses[0] !== "code") throw new RegistrationError("invalid_client_metadata", "response_types is code");
  const from = addressKey(ip);
  const minuteAgo = new Date(now.getTime() - 60_000);
  const { rows: counts } = await pool.query<{ mine: number; all: number }>(
    "SELECT count(*) FILTER (WHERE registered_from = $1)::int AS mine, count(*)::int AS all FROM app.oauth_client WHERE created_at > $2",
    [from, minuteAgo],
  );
  if (counts[0]!.mine >= REGISTER_PER_ADDRESS || counts[0]!.all >= REGISTER_IN_ALL) throw new RegistrationError("too_many", "too many apps registered just now: try again in a minute", 429);
  const id = `cli_${randomBytes(18).toString("base64url")}`;
  // Kept in one order, as the column's check names the two sets (M7 PR 6f).
  const kept = grants.includes("refresh_token") ? ["authorization_code", "refresh_token"] : ["authorization_code"];
  await pool.query("INSERT INTO app.oauth_client (id, name, redirect_uris, registered_from, created_at, grant_types) VALUES ($1, $2, $3, $4, $5, $6)", [id, name, redirects, from, now, kept]);
  return {
    client_id: id,
    client_id_issued_at: Math.floor(now.getTime() / 1000),
    client_name: name,
    redirect_uris: redirects,
    grant_types: kept,
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

export class RegistrationError extends Error {
  override name = "RegistrationError";
  readonly code: string;
  readonly status: number;
  constructor(code: string, description: string, status = 400) {
    super(description);
    this.code = code;
    this.status = status;
  }
}

/**
 * Deletes registered clients a day old that no token row names: never connected, or whose connections have stopped and
 * been swept by pruneTokens (90 days after they stopped). A connection always outlives its client's row.
 */
export async function pruneClients(pool: pg.Pool, now = new Date()): Promise<number> {
  const { rowCount } = await pool.query(
    `DELETE FROM app.oauth_client c WHERE c.created_at < $1
       AND NOT EXISTS (SELECT 1 FROM app.api_token t WHERE t.registered_client = c.id)
       AND NOT EXISTS (SELECT 1 FROM app.oauth_code k WHERE k.client_kind = 'registered' AND k.client_id = c.id AND k.used_at IS NULL)`,
    [new Date(now.getTime() - 86_400_000)],
  );
  return rowCount ?? 0;
}

export { TokenRefusal };
