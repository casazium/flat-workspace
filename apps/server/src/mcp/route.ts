import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import type { Caller, ToolDeps } from "../agent/tools.ts";
import { bearerOf, checkToken, countCall, TokenRefusal, type TokenCaller } from "../tokens/tokens.ts";
import { serverFor } from "./tools.ts";

/**
 * The MCP server (docs/design/m6-ai-mcp.md, "The MCP server"; M6 PR 3b; decision 0084): `POST /mcp`, stateless
 * Streamable HTTP through the official SDK, serving clients of the 2026-07-28 revision and 2025-era clients from one
 * endpoint, a fresh server for every request.
 *
 * The bearer token is the only way in: the session cookie is never read here, no CORS headers are sent, and a request
 * from a browser page on another site (one that carries an `Origin` other than the app's own) is refused before the
 * token is looked at. Every request checks the token now (its person's membership and role, and whether MCP is on) and
 * counts against the token's and the workspace's limits; a refused request says when to try again.
 *
 * A token is never logged or sent back: the SDK gets the token's id in its place.
 */

export type McpRouteDeps = {
  readonly pool: pg.Pool;
  readonly bodies: ToolDeps["bodies"];
  /** The app's own origin, the one `Origin` a browser request may carry. */
  readonly publicUrl: string;
  /** The server's version, as the MCP server names itself. */
  readonly version?: string;
};

/**
 * Requests the server doesn't take: a batch (an array, which 2025-06-18 dropped and which would let one counted request
 * carry a hundred calls), and `subscriptions/listen`, a stream that would outlive the token check made when it opened.
 */
export function refusedShape(body: unknown): string | null {
  if (Array.isArray(body)) return "batches aren't accepted: send one request at a time";
  if (typeof body === "object" && body !== null && (body as { method?: unknown }).method === "subscriptions/listen") return "subscriptions aren't offered here";
  return null;
}

/** Headers that describe one connection, or a body that is sent again here in another form: not passed on. */
const NOT_PASSED = new Set(["authorization", "cookie", "host", "connection", "keep-alive", "transfer-encoding", "content-length", "upgrade", "te", "trailer", "proxy-authorization"]);

/** The request's headers as the SDK gets them: without the token, the cookie, or what describes the connection. */
export function headersFor(given: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(given)) {
    if (NOT_PASSED.has(name.toLowerCase()) || value === undefined) continue;
    headers.set(name, String(value));
  }
  return headers;
}

/** The largest request a client may send: a tool's Markdown is at most 200,000 characters, so a megabyte is plenty. */
export const MCP_BODY_LIMIT = 1024 * 1024;

/** A name the history and the activity list accept: the token's name, cut to 100 UTF-16 units at a character boundary. */
export function noteName(name: string): string {
  let out = "";
  for (const c of name) {
    if (out.length + c.length > 100) break;
    out += c;
  }
  return out;
}

/** The person a token acts as, as the shared tools take them. */
export const callerOfToken = (t: TokenCaller): Caller => ({
  userId: t.userId,
  workspaceId: t.workspaceId,
  role: t.role,
  level: t.level,
  agent: { via: "mcp", key: t.tokenId, name: noteName(t.tokenName) },
  // The person's own tool, with their own token: nobody else can read what it's sent, so Private is theirs to use.
  privateAllowed: true,
});

type Extra = { caller: Caller };

export function registerMcp(app: FastifyInstance, deps: McpRouteDeps) {
  const { pool, bodies, publicUrl } = deps;
  const own = new URL(publicUrl).origin;
  const tools: ToolDeps = { pool, bodies };
  const failed = (tool: string, error: unknown) => app.log.error({ err: error, tool }, "mcp: a tool failed");
  const handler = createMcpHandler(
    // The route below gives every request its caller, checked, before the SDK sees it.
    (ctx) => serverFor(tools, (ctx.authInfo!.extra as Extra).caller, deps.version ?? "1", failed),
    { legacy: "stateless", maxRequestBodySize: MCP_BODY_LIMIT, logger: {}, onerror: (error) => app.log.warn({ err: error }, "mcp: a request was refused") },
  );
  app.addHook("onClose", async () => handler.close());

  // Where a client finds how to sign in (RFC 9728 §5.1; decision 0085), and the scope it should ask for.
  const challenge = `Bearer realm="mcp", resource_metadata="${own}/.well-known/oauth-protected-resource/mcp", scope="read write"`;
  const refuse = (reply: FastifyReply, status: number, message: string, tokenSent = false) => {
    reply.header("cache-control", "no-store");
    // Without a token the challenge names no error (RFC 6750 §3.1); with one that isn't valid, it says so.
    if (status === 401) reply.header("www-authenticate", tokenSent ? `${challenge}, error="invalid_token"` : challenge);
    return reply.status(status).send({ error: message });
  };

  app.post(
    "/mcp",
    { bodyLimit: MCP_BODY_LIMIT },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const origin = request.headers.origin;
      if (origin !== undefined && origin !== own) return refuse(reply, 403, "requests from other sites aren't accepted");
      const shape = refusedShape(request.body);
      if (shape !== null) return refuse(reply, 400, shape);
      let caller: Caller;
      try {
        const token = await checkToken(pool, bearerOf(request.headers.authorization));
        await countCall(pool, token);
        caller = callerOfToken(token);
      } catch (error) {
        if (!(error instanceof TokenRefusal)) throw error;
        if (error.retryAfterS !== undefined) reply.header("retry-after", String(error.retryAfterS));
        return refuse(reply, error.status, error.message, request.headers.authorization !== undefined);
      }
      const headers = headersFor(request.headers);
      const auth: AuthInfo = { token: caller.agent.key, clientId: caller.agent.key, scopes: [caller.level], extra: { caller } satisfies Extra };
      // A client that goes away stops what its request started.
      const gone = new AbortController();
      request.raw.on("close", () => {
        if (!reply.raw.writableFinished) gone.abort();
      });
      const answer = await handler.fetch(new Request(new URL(request.url, own), { method: "POST", headers, body: JSON.stringify(request.body), signal: gone.signal }), {
        authInfo: auth,
        parsedBody: request.body,
      });
      reply.status(answer.status);
      answer.headers.forEach((value, name) => void reply.header(name, value));
      reply.header("cache-control", "no-store");
      return reply.send(answer.body ?? "");
    },
  );

  // Stateless: no session to open a stream on or to end.
  const notAllowed = async (_request: FastifyRequest, reply: FastifyReply) => reply.status(405).header("allow", "POST").send({ error: "only POST is served here" });
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);
}
