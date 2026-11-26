import { issueToken } from "@workspace/tokens";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import type pg from "pg";
import { acceptInvite, InviteError, listMembers, SESSION_DAYS, sessionFor, signOut, type Session } from "./auth.ts";
import { createPage, listPages, PageNotFound, restorePage, trashPage, updatePage, type PageChange } from "./pages.ts";

/**
 * M1's API (docs/design/m1-editor.md, PR 4): the invite sign-in, sync tokens for `apps/sync`, and the page list.
 *
 * The session is an httpOnly, SameSite=Lax cookie, so another site can't send it with a POST, and only JSON bodies are
 * accepted, so a plain HTML form can't post to the API either. Every page route is scoped to the session's workspace.
 */
export type AppOptions = { pool: pg.Pool; tokenSecret: string; production: boolean; logger?: boolean };

export const SESSION_COOKIE = "fw_session";
/** Sync tokens live 15 minutes; the web app asks for a new one before that. */
export const SYNC_TOKEN_S = 15 * 60;
const MAX_TITLE = 2000;

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** The session cookie's value, if the request has exactly one. */
export function cookieValue(header: string | undefined, name = SESSION_COOKIE): string | undefined {
  const values = (header ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1));
  return values.length === 1 ? values[0] : undefined;
}

const text = (maxLength: number, minLength = 0) => ({ type: "string", minLength, maxLength });
const icon = { anyOf: [text(64, 1), { type: "null" }] };
const pageParams = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^\\S{1,200}$" } } };

function checkText(value: string | undefined | null, field: string): void {
  if (typeof value === "string" && !value.isWellFormed()) throw new HttpError(400, `${field} has an unpaired surrogate`);
}

export function buildApp({ pool, tokenSecret, production, logger = false }: AppOptions): FastifyInstance {
  // Unknown fields are refused rather than dropped, and nothing is coerced: "123" is not a title of 123.
  const app = Fastify({ logger, bodyLimit: 64 * 1024, ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  // text/plain is a type a cross-site form may send; only application/json is parsed.
  app.removeContentTypeParser("text/plain");

  app.setErrorHandler((error: Error & { statusCode?: number; validation?: unknown }, request, reply) => {
    if (error instanceof PageNotFound) return reply.status(404).send({ error: error.message });
    if (error instanceof InviteError) return reply.status(403).send({ error: error.message });
    if (error instanceof RangeError) return reply.status(400).send({ error: error.message });
    const status = error.statusCode ?? 500;
    if (status >= 500) {
      request.log.error(error);
      return reply.status(500).send({ error: "internal error" });
    }
    return reply.status(status).send({ error: error.message });
  });

  const cookie = (secret: string, maxAgeS: number) =>
    `${SESSION_COOKIE}=${secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${production ? "; Secure" : ""}`;

  async function session(request: FastifyRequest): Promise<Session> {
    const secret = cookieValue(request.headers.cookie);
    const found = secret === undefined ? null : await sessionFor(pool, secret);
    if (found === null) throw new HttpError(401, "sign in first");
    return found;
  }

  const me = (s: Session) => ({ user: { id: s.userId, name: s.userName }, workspace: { id: s.workspaceId, name: s.workspaceName } });

  app.post<{ Body: { invite: string; name: string } }>(
    "/api/invites/accept",
    { schema: { body: { type: "object", additionalProperties: false, required: ["invite", "name"], properties: { invite: text(100, 1), name: text(200, 1) } } } },
    async (request, reply) => {
      const signIn = await acceptInvite(pool, request.body.invite, request.body.name);
      reply.header("set-cookie", cookie(signIn.secret, SESSION_DAYS * 24 * 60 * 60));
      return me(signIn.session);
    },
  );

  app.get("/api/me", async (request) => me(await session(request)));

  app.get("/api/members", async (request) => ({ members: await listMembers(pool, (await session(request)).workspaceId) }));

  app.post("/api/session/token", async (request) => {
    const s = await session(request);
    const now = Date.now();
    const token = issueToken({ sub: s.userId, ws: s.workspaceId, name: s.userName }, { secret: tokenSecret, lifetimeS: SYNC_TOKEN_S, now });
    return { token, expiresAt: new Date(Math.floor(now / 1000) * 1000 + SYNC_TOKEN_S * 1000).toISOString() };
  });

  app.post("/api/sign-out", async (request, reply) => {
    const secret = cookieValue(request.headers.cookie);
    if (secret !== undefined) await signOut(pool, secret);
    reply.header("set-cookie", cookie("", 0));
    return { signedOut: true };
  });

  app.get<{ Querystring: { trashed?: "true" | "false" } }>(
    "/api/pages",
    { schema: { querystring: { type: "object", additionalProperties: false, properties: { trashed: { enum: ["true", "false"] } } } } },
    async (request) => ({ pages: await listPages(pool, (await session(request)).workspaceId, { trashed: request.query.trashed === "true" }) }),
  );

  app.post<{ Body: { title?: string; icon?: string | null; parentId?: string | null } }>(
    "/api/pages",
    {
      // A new page needs no fields, so a request with no body at all is an empty one.
      preValidation: async (request) => {
        request.body ??= {};
      },
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          properties: { title: text(MAX_TITLE), icon, parentId: { anyOf: [{ type: "string", pattern: "^\\S{1,200}$" }, { type: "null" }] } },
        },
      },
    },
    async (request, reply) => {
      const s = await session(request);
      checkText(request.body.title, "title");
      checkText(request.body.icon, "icon");
      reply.status(201);
      return { page: await createPage(pool, s.workspaceId, request.body) };
    },
  );

  app.patch<{ Params: { id: string }; Body: PageChange }>(
    "/api/pages/:id",
    { schema: { params: pageParams, body: { type: "object", additionalProperties: false, minProperties: 1, properties: { title: text(MAX_TITLE), icon } } } },
    async (request) => {
      const s = await session(request);
      checkText(request.body.title, "title");
      checkText(request.body.icon, "icon");
      return { page: await updatePage(pool, s.workspaceId, request.params.id, request.body) };
    },
  );

  app.post<{ Params: { id: string } }>("/api/pages/:id/trash", { schema: { params: pageParams } }, async (request) => ({
    ids: await trashPage(pool, (await session(request)).workspaceId, request.params.id),
  }));

  app.post<{ Params: { id: string } }>("/api/pages/:id/restore", { schema: { params: pageParams } }, async (request) => ({
    ids: await restorePage(pool, (await session(request)).workspaceId, request.params.id),
  }));

  return app;
}
