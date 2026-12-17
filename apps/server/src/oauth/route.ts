import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { fetchJson, JSON_RULES } from "../previews/fetch.ts";
import type pg from "pg";
import { LEVELS } from "../tokens/tokens.ts";
import { PRODUCT_NAME } from "../product.ts";
import { addressKey, MetadataClients, register, RegistrationError } from "./clients.ts";
import {
  approve,
  checkRequest,
  ConsentRefusal,
  consentWorkspaces,
  deny,
  OAuthError,
  redeemCode,
  redeemRefresh,
  type AuthorizeParams,
  type Checked,
  type ConsentWorkspace,
} from "./grants.ts";

/**
 * The MCP server's authorization server (M6 PR 4a; docs/design/m6-ai-mcp.md, "The MCP server"; decision 0085):
 *
 * - the metadata documents (RFC 9728 and RFC 8414), the token endpoint and registration (RFC 7591), which clients
 *   call from their servers: no cookie read, no Origin needed, `Access-Control-Allow-Origin: *` for browser-based ones;
 * - the consent screen's routes, which the app's page at /oauth/authorize calls: the app's own Origin required, and
 *   the session cookie for approving.
 */
export type OAuthRouteDeps = {
  readonly pool: pg.Pool;
  readonly publicUrl: string;
  /** The signed-in account, or a 401. */
  readonly account: (request: FastifyRequest) => Promise<{ id: string; email: string }>;
  /** The client's address, from the proxy's header. */
  readonly clientAddress: (request: FastifyRequest) => string;
  readonly documents?: MetadataClients;
  readonly now?: () => Date;
};

/** Consent-screen checks from one address, per minute: each may fetch a client's document. */
export const CHECKS_PER_ADDRESS = 30;

/** What the consent screen is told about a request it may show. */
export type CheckAnswer =
  | { state: "untrusted"; message: string }
  | { state: "back"; message: string; back: string }
  | {
      state: "ok";
      /** `refreshes`: whether the app stays connected; without refresh tokens it's for one hour (M7 PR 6f). */
      app: { name: string; from: { kind: "metadata"; host: string } | { kind: "registered" }; verified: boolean; refreshes: boolean };
      redirect: { host: string; loopback: boolean };
      maxLevel: (typeof LEVELS)[number];
      /** Null when nobody is signed in: the page asks them to sign in first. */
      account: { email: string; workspaces: ConsentWorkspace[] } | null;
    };

/** Counts per key per minute, in memory: a server's own share, which is what an address's limit needs. */
export class MinuteLimiter {
  readonly #counts = new Map<string, number>();
  #minute = -1;
  readonly #limit: number;
  constructor(limit: number) {
    this.#limit = limit;
  }
  /** Whether one more is allowed now, counting it if so. */
  take(key: string, now: number): boolean {
    const minute = Math.floor(now / 60_000);
    if (minute !== this.#minute) {
      this.#counts.clear();
      this.#minute = minute;
    }
    const n = this.#counts.get(key) ?? 0;
    if (n >= this.#limit) return false;
    this.#counts.set(key, n + 1);
    return true;
  }
}

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };
const ANYONE = { "access-control-allow-origin": "*" };

export function registerOAuth(app: FastifyInstance, deps: OAuthRouteDeps): void {
  const { pool } = deps;
  const issuer = new URL(deps.publicUrl).origin;
  // Never our own site: a document there would read as "details came from" us.
  const ownRules = { ...JSON_RULES, ownHost: new URL(issuer).hostname };
  const documents = deps.documents ?? new MetadataClients((url) => fetchJson(url, { rules: ownRules }), undefined, (url, reason) => app.log.info({ oauthClientDocument: url, reason }, "an OAuth client's metadata document couldn't be used"));
  const now = deps.now ?? (() => new Date());
  const checks = new MinuteLimiter(CHECKS_PER_ADDRESS);

  const resourceMetadata = {
    resource: `${issuer}/mcp`,
    authorization_servers: [issuer],
    scopes_supported: [...LEVELS],
    bearer_methods_supported: ["header"],
    resource_name: `${PRODUCT_NAME} MCP server`,
  };
  const serverMetadata = {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/api/oauth/token`,
    registration_endpoint: `${issuer}/api/oauth/register`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...LEVELS],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };

  // Browser-based clients ask before a cross-site POST with JSON; nothing here reads a cookie.
  const preflight = (_request: FastifyRequest, reply: FastifyReply) =>
    reply
      .status(204)
      .headers({ ...ANYONE, "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type, mcp-protocol-version", "access-control-max-age": "86400" })
      .send();
  for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server", "/api/oauth/token", "/api/oauth/register"]) {
    app.options(path, preflight);
  }
  const metadata = (doc: object) => (_request: FastifyRequest, reply: FastifyReply) => reply.headers({ ...ANYONE, "cache-control": "max-age=3600" }).send(doc);
  app.get("/.well-known/oauth-protected-resource", metadata(resourceMetadata));
  app.get("/.well-known/oauth-protected-resource/mcp", metadata(resourceMetadata));
  app.get("/.well-known/oauth-authorization-server", metadata(serverMetadata));

  /** The consent screen's routes take the app's own Origin only: a page elsewhere can't drive them. */
  function ownOrigin(request: FastifyRequest): void {
    if (request.headers.origin !== issuer) throw new ConsentRefusal(403, "requests from other sites aren't accepted");
  }
  /** The body schemas below make `params` an object of strings. */
  async function checked(request: FastifyRequest<{ Body: { params: AuthorizeParams } }>): Promise<Checked> {
    const result = await checkRequest(pool, documents, issuer, request.body.params);
    if (result.kind !== "ok") throw new ConsentRefusal(400, result.message);
    return result;
  }
  const signedIn = (request: FastifyRequest) =>
    deps.account(request).then(
      (a) => a,
      (error: { statusCode?: number }) => {
        if (error.statusCode === 401) return null;
        throw error;
      },
    );

  const consentBody = { type: "object", required: ["params"], properties: { params: { type: "object", maxProperties: 40, additionalProperties: { type: "string", maxLength: 4_000 } } } } as const;

  app.post<{ Body: { params: AuthorizeParams } }>("/api/oauth/authorize/check", { schema: { body: { ...consentBody, additionalProperties: false } } }, async (request, reply): Promise<CheckAnswer> => {
    ownOrigin(request);
    reply.headers(NO_STORE);
    if (!checks.take(addressKey(deps.clientAddress(request)), now().getTime())) throw new ConsentRefusal(429, "too many requests just now: try again in a minute");
    const result = await checkRequest(pool, documents, issuer, request.body.params);
    if (result.kind === "untrusted") return { state: "untrusted", message: result.message };
    if (result.kind === "back") return { state: "back", message: result.message, back: result.back };
    const me = await signedIn(request);
    const redirect = new URL(result.redirectUri);
    return {
      state: "ok",
      app: {
        name: result.client.name,
        from: result.client.kind === "metadata" ? { kind: "metadata", host: new URL(result.client.id).host } : { kind: "registered" },
        // Any program on the person's computer can borrow a known client's id with a loopback redirect.
        // And a document's word is only as good as its host: it's verified only when it sends people back to that host.
        verified: result.client.kind === "metadata" && !result.loopback && new URL(result.client.id).host === redirect.host,
        refreshes: result.client.refresh,
      },
      redirect: { host: redirect.host, loopback: result.loopback },
      maxLevel: result.maxLevel,
      account: me === null ? null : { email: me.email, workspaces: await consentWorkspaces(pool, me.id, now()) },
    };
  });

  app.post<{ Body: { params: AuthorizeParams; workspaceId: string; level: string; expiresInDays: number; refreshes?: boolean } }>(
    "/api/oauth/authorize/approve",
    {
      schema: {
        body: {
          ...consentBody,
          required: ["params", "workspaceId", "level", "expiresInDays"],
          additionalProperties: false,
          properties: { ...consentBody.properties, workspaceId: { type: "string", maxLength: 200 }, level: { type: "string", maxLength: 10 }, expiresInDays: { type: "integer" }, refreshes: { type: "boolean" } },
        },
      },
    },
    async (request, reply) => {
      ownOrigin(request);
      reply.headers(NO_STORE);
      const me = await deps.account(request);
      const ok = await checked(request);
      return { redirect: await approve(pool, ok, issuer, me.id, request.body, now()) };
    },
  );

  app.post<{ Body: { params: AuthorizeParams } }>("/api/oauth/authorize/deny", { schema: { body: { ...consentBody, additionalProperties: false } } }, async (request, reply) => {
    ownOrigin(request);
    reply.headers(NO_STORE);
    return { redirect: deny(await checked(request), issuer) };
  });

  app.post("/api/oauth/register", async (request, reply) => {
    reply.headers({ ...ANYONE, ...NO_STORE });
    try {
      return reply.status(201).send(await register(pool, request.body, deps.clientAddress(request), now()));
    } catch (error) {
      if (!(error instanceof RegistrationError)) throw error;
      return reply.status(error.status).send({ error: error.code, error_description: error.message });
    }
  });

  // Only the token endpoint reads form bodies, in a scope of its own: every other route still takes JSON only, which
  // the app's protection against other sites' forms relies on.
  app.register(async (scope) => {
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 16 * 1024 }, (_request, body, done) => {
      const form: Record<string, string> = {};
      for (const [k, v] of new URLSearchParams(body as string)) {
        // A parameter sent twice is refused (RFC 6749 §3.2).
        if (k in form) return done(new OAuthError("invalid_request", `${k} was sent more than once`), undefined);
        form[k] = v;
      }
      done(null, form);
    });
    // Form-encoded only, as RFC 6749 §4.1.3 has it: not the JSON the rest of the API takes.
    scope.removeContentTypeParser("application/json");
    scope.setErrorHandler((error: Error & { statusCode?: number }, request, reply) => {
      reply.headers({ ...ANYONE, ...NO_STORE });
      if (error instanceof OAuthError) return reply.status(error.status).send({ error: error.code, error_description: error.message });
      if (error.statusCode === 415) return reply.status(400).send({ error: "invalid_request", error_description: "send the request form-encoded" });
      if (error.statusCode !== undefined && error.statusCode < 500) return reply.status(400).send({ error: "invalid_request", error_description: error.message });
      request.log.error(error);
      return reply.status(500).send({ error: "server_error", error_description: "something went wrong on the server" });
    });
    scope.post<{ Body: Record<string, string> }>("/api/oauth/token", async (request, reply) => {
      reply.headers({ ...ANYONE, ...NO_STORE });
      // The scope's only parser gives an object; a request with no body has none.
      const form = request.body ?? {};
      if (form["client_id"] === undefined) throw new OAuthError("invalid_client", "client_id is required", 401);
      if (form["grant_type"] === "authorization_code") return redeemCode(pool, issuer, form, now());
      if (form["grant_type"] === "refresh_token") return redeemRefresh(pool, issuer, form, now());
      throw new OAuthError("unsupported_grant_type", "grant_type is authorization_code or refresh_token");
    });
  });
}

export { ConsentRefusal };
