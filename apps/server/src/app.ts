import { canInvite, ROLES, type Role } from "@workspace/access";
import { issueToken, POWERSYNC_AUDIENCE } from "@workspace/tokens";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { isIP } from "node:net";
import type pg from "pg";
import { account, AccountError, allowCodeRequest, memberSession, pendingRedemption, redeem, REDEMPTION_MINUTES, startRedemption } from "./accounts.ts";
import { acceptInvite, createInvite, InviteError, listMembers, MAX_INVITE_DAYS, SESSION_DAYS, sessionFor, signOut, type Session } from "./auth.ts";
import { BASE_PATH, CODE_DIGITS, createAuth, INVITE_COOKIE } from "./better-auth.ts";
import { DEFAULT_IP_HEADER, DEFAULT_PUBLIC_URL, DEV_AUTH_SECRET, type GoogleConfig } from "./config.ts";
import { cookieValue as cookieOf } from "./cookies.ts";
import { MailError, memoryTransport, type Transport } from "./mail.ts";
import { applyUpload } from "./upload/apply.ts";
import { Refusal } from "./upload/changes.ts";
import { BadRequest, MAX_BODY_BYTES, parseUpload } from "./upload/parse.ts";
import { createPage, listPages, PageNotFound, restorePage, trashPage, updatePage, type PageChange } from "./pages.ts";
import type { StorageSummary } from "./compaction.ts";
import { LinkLimiter, openLink } from "./links.ts";

/**
 * The API: M1's invite sign-in, sync tokens for `apps/sync`, and the page list (docs/design/m1-editor.md, PR 4), and
 * M2's accounts beside them (docs/design/m2-sync.md, PR 5a) until the web app moves to accounts (5b).
 *
 * Sessions are httpOnly, SameSite=Lax cookies, so another site can't send them with a POST, and only JSON bodies are
 * accepted, so a plain HTML form can't post to the API either. Every page route is scoped to one workspace: M1's
 * session's, or for an account the one named by the `x-workspace-id` header, which must be one of its memberships.
 * A custom header also means another site's script can't send the request without a CORS preflight, which is refused.
 */
/** Why M1's page routes refuse guests, who get their pages as synced rows instead. */
export const GUEST_PAGES = "guests see the pages shared with them once the app reads synced rows (M2 PR 10a)";

export type AppOptions = {
  pool: pg.Pool;
  tokenSecret: string;
  production: boolean;
  logger?: boolean;
  publicUrl?: string;
  authSecret?: string;
  ipHeader?: string;
  /** null runs without sign-in mail: code requests are answered 503. */
  mail?: Transport | null;
  onMailError?: (error: unknown) => void;
  /** Google sign-in's client (M2 PR 7); without it, Google sign-in is answered 503. */
  google?: GoogleConfig | null;
  /** The latest measure of PowerSync's storage (compaction.ts, M2 PR 9c), or null when it isn't measured. */
  storageHealth?: () => StorageSummary | null;
  /** How many link lookups each client address may make (M2 PR 12b). */
  linkLimiter?: LinkLimiter;
};

export const WORKSPACE_HEADER = "x-workspace-id";
/**
 * The only Better Auth routes the API forwards, each with a body schema that refuses unknown fields. Everything else
 * under /api/auth, its password, account-linking and profile routes included, is a 404.
 */
const email = { type: "string", minLength: 3, maxLength: 254 };
export const AUTH_ROUTES: ReadonlyArray<{ method: "GET" | "POST"; path: string; body?: object }> = [
  { method: "POST", path: "/email-otp/send-verification-otp", body: { type: "object", additionalProperties: false, required: ["email", "type"], properties: { email, type: { const: "sign-in" } } } },
  { method: "POST", path: "/sign-in/email-otp", body: { type: "object", additionalProperties: false, required: ["email", "otp"], properties: { email, otp: { type: "string", pattern: `^[0-9]{${CODE_DIGITS}}$` } } } },
  { method: "GET", path: "/get-session" },
  { method: "POST", path: "/sign-out" },
  // Google (M2 PR 7). The app names where to return to, from a fixed list; the server fills in the rest (below).
  { method: "POST", path: "/sign-in/social", body: { type: "object", additionalProperties: false, required: ["provider", "next"], properties: { provider: { const: "google" }, next: { enum: ["workspace", "invite"] } } } },
  { method: "GET", path: "/callback/google" },
];

/** Where the app is sent back to after Google, by the `next` it asked for; errors come back to the same place. */
export const GOOGLE_RETURN = { workspace: "/", invite: "/invite?resume" } as const;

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
export const cookieValue = (header: string | undefined, name = SESSION_COOKIE): string | undefined => cookieOf(header, name);

const text = (maxLength: number, minLength = 0) => ({ type: "string", minLength, maxLength });
const icon = { anyOf: [text(64, 1), { type: "null" }] };
const pageParams = { type: "object", required: ["id"], properties: { id: { type: "string", pattern: "^\\S{1,200}$" } } };

function checkText(value: string | undefined | null, field: string): void {
  if (typeof value === "string" && !value.isWellFormed()) throw new HttpError(400, `${field} has an unpaired surrogate`);
}

export function buildApp({
  pool,
  tokenSecret,
  production,
  logger = false,
  publicUrl = DEFAULT_PUBLIC_URL,
  authSecret = DEV_AUTH_SECRET,
  ipHeader = DEFAULT_IP_HEADER,
  mail = memoryTransport(),
  onMailError,
  google = null,
  storageHealth = () => null,
  linkLimiter = new LinkLimiter(),
}: AppOptions): FastifyInstance {
  const mailOff: Transport = { send: () => Promise.reject(new MailError("sign-in mail is off")) };
  const auth = createAuth({ pool, secret: authSecret, publicUrl, production, ipHeader, mail: mail ?? mailOff, google, ...(onMailError ? { onMailError } : {}) });
  // Unknown fields are refused rather than dropped, and nothing is coerced: "123" is not a title of 123.
  const app = Fastify({ logger, bodyLimit: 64 * 1024, ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  // text/plain is a type a cross-site form may send; only application/json is parsed.
  app.removeContentTypeParser("text/plain");

  app.setErrorHandler((error: Error & { statusCode?: number; validation?: unknown }, request, reply) => {
    if (error instanceof PageNotFound) return reply.status(404).send({ error: error.message });
    if (error instanceof BadRequest) return reply.status(400).send({ error: error.message });
    // A REST page write that would break a guest-table cap (upload/guests.ts); the upload endpoint answers per operation instead.
    if (error instanceof Refusal) return reply.status(409).send({ error: error.message });
    if (error instanceof InviteError) return reply.status(403).send({ error: error.message });
    if (error instanceof AccountError) return reply.status(error.status).send({ error: error.message });
    // Our own refusals say what they mean, a 503 included; only unexpected errors become "internal error".
    if (error instanceof HttpError) return reply.status(error.statusCode).send({ error: error.message });
    // Our own RangeErrors are bad input; Fastify's (a body over the limit) carry their own status.
    if (error instanceof RangeError && error.statusCode === undefined) return reply.status(400).send({ error: error.message });
    const status = error.statusCode ?? 500;
    if (status >= 500) {
      request.log.error(error);
      return reply.status(500).send({ error: "internal error" });
    }
    return reply.status(status).send({ error: error.message });
  });

  const cookie = (secret: string, maxAgeS: number) =>
    `${SESSION_COOKIE}=${secret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${production ? "; Secure" : ""}`;

  const headersOf = (request: FastifyRequest): Headers => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    return headers;
  };

  /** The signed-in account, from Better Auth's session cookie. Our routes never refresh it; its own get-session does. */
  async function accountOf(request: FastifyRequest): Promise<{ id: string; email: string }> {
    const found = await auth.api.getSession({ headers: headersOf(request), query: { disableRefresh: true } });
    if (found === null) throw new HttpError(401, "sign in first");
    return { id: found.user.id, email: found.user.email };
  }

  /**
   * The session for a request: an account's in the workspace the header names, or M1's. Guests are let through only
   * where `guests` says so: M1's page routes list and write every workspace page, so they stay closed to guests, who
   * read their pages from synced rows (`guest_page`) once the app does (M2 PR 10a).
   */
  async function session(request: FastifyRequest, { guests = false } = {}): Promise<Session & { role?: Role }> {
    const workspace = request.headers[WORKSPACE_HEADER];
    if (workspace !== undefined) {
      if (typeof workspace !== "string" || !/^\S{1,200}$/.test(workspace)) throw new HttpError(400, `${WORKSPACE_HEADER} must name one workspace`);
      const member = await memberSession(pool, (await accountOf(request)).id, workspace);
      // The same answer for a workspace that doesn't exist and one you aren't in.
      if (member === null) throw new HttpError(404, "no such workspace");
      if (member.role === "guest" && !guests) throw new HttpError(403, GUEST_PAGES);
      return member;
    }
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

  /**
   * For the deployment's health checks and the operator (M2 PR 9c): whether the database answers, and PowerSync's
   * storage as last measured. Totals only, never a bucket's name, which would name a workspace or a person.
   */
  app.get("/api/health", async (_request, reply) => {
    const database = await pool.query("SELECT 1").then(
      () => true,
      () => false,
    );
    return reply.status(database ? 200 : 503).send({ ok: database, database: database ? "up" : "down", powersync: storageHealth() });
  });

  app.get("/api/me", async (request) => me(await session(request, { guests: true })));

  app.get("/api/members", async (request) => {
    const s = await session(request, { guests: true });
    // M1's sessions aren't accounts and see everyone, as before; an account sees whom packages/access lets it.
    return { members: await listMembers(pool, s.workspaceId, s.role === undefined ? undefined : s.userId) };
  });

  // The token names only the user (M2 PR 6a), and apps/sync decides each page from their membership and shares, so a
  // guest's token opens only the pages shared with them.
  app.post("/api/session/token", async (request) => {
    const s = await session(request, { guests: true });
    const now = Date.now();
    const token = issueToken({ sub: s.userId, name: s.userName }, { secret: tokenSecret, lifetimeS: SYNC_TOKEN_S, now });
    return { token, expiresAt: new Date(Math.floor(now / 1000) * 1000 + SYNC_TOKEN_S * 1000).toISOString() };
  });

  /**
   * A token for the PowerSync service (M2 PR 9a). It names only the account: what the account's device receives is
   * decided by the streams (powersync/sync-config.yaml) from its memberships, so it needs no workspace. An account
   * gets one once it has a name, which joining a workspace gives it; before that there is nothing for it to sync.
   */
  app.post("/api/powersync/token", async (request) => {
    const me = await accountOf(request);
    const name = (await account(pool, me.id, me.email)).user.name;
    if (name === null) throw new HttpError(409, "join a workspace first");
    const now = Date.now();
    const token = issueToken({ sub: me.id, name }, { secret: tokenSecret, audience: POWERSYNC_AUDIENCE, lifetimeS: SYNC_TOKEN_S, now });
    return { token, expiresAt: new Date(Math.floor(now / 1000) * 1000 + SYNC_TOKEN_S * 1000).toISOString() };
  });

  /**
   * A read-only link's token for a sync token on its page (M2 PR 12b), for anyone holding the link: no session is
   * read or set. Every link that doesn't open gets the same 404. The token travels in the body, never in a URL.
   */
  app.post<{ Body: { token: string } }>(
    "/api/links/open",
    { schema: { body: { type: "object", additionalProperties: false, required: ["token"], properties: { token: text(100, 1) } } } },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      if (!linkLimiter.allow(clientAddress(request))) throw new HttpError(429, "too many links opened from here; try again in a minute");
      const opened = await openLink(pool, request.body.token, { secret: tokenSecret });
      if (opened === null) throw new HttpError(404, "link not found");
      return opened;
    },
  );

  app.post("/api/sign-out", async (request, reply) => {
    const secret = cookieValue(request.headers.cookie);
    if (secret !== undefined) await signOut(pool, secret);
    reply.header("set-cookie", cookie("", 0));
    return { signedOut: true };
  });

  // --- Accounts (M2 PR 5a) ---

  const inviteCookie = (secret: string, maxAgeS: number) =>
    `${INVITE_COOKIE}=${secret}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${production ? "; Secure" : ""}`;

  /** Step 1 of joining: checks an account invite and sets the cookie that lets a new address get a code and an account. */
  app.post<{ Body: { invite: string } }>(
    "/api/invites/start",
    { schema: { body: { type: "object", additionalProperties: false, required: ["invite"], properties: { invite: text(100, 1) } } } },
    async (request, reply) => {
      const started = await startRedemption(pool, request.body.invite);
      reply.header("set-cookie", inviteCookie(started.secret, REDEMPTION_MINUTES * 60));
      return { workspace: started.workspace, role: started.role };
    },
  );

  /** Step 2: the signed-in account joins the workspace. The name others see is required the first time. */
  app.post<{ Body: { name?: string } }>(
    "/api/invites/redeem",
    {
      preValidation: async (request) => {
        request.body ??= {};
      },
      schema: { body: { type: "object", additionalProperties: false, properties: { name: text(200, 1) } } },
    },
    async (request, reply) => {
      const me = await accountOf(request);
      const joined = await redeem(pool, cookieOf(request.headers.cookie, INVITE_COOKIE), me.id, request.body.name);
      reply.header("set-cookie", inviteCookie("", 0));
      return joined;
    },
  );

  /** The invite being redeemed in this browser, if any: the app asks after coming back from Google (M2 PR 7). */
  app.get("/api/invites/pending", async (request) => {
    const pending = await pendingRedemption(pool, cookieOf(request.headers.cookie, INVITE_COOKIE));
    if (pending === null) throw new InviteError("this invite has expired or was already used");
    return { workspace: pending.workspace, role: pending.role };
  });

  /** How this server lets people sign in, so the app offers only what works. */
  app.get("/api/sign-in-methods", async () => ({ code: mail !== null, google: google !== null }));

  app.get("/api/account", async (request) => {
    const me = await accountOf(request);
    return account(pool, me.id, me.email);
  });

  /** A new invite to the workspace in the header, by an owner or admin; only owners may invite owners. */
  app.post<{ Body: { role: Role; days?: number; uses?: number } }>(
    "/api/invites",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["role"],
          properties: { role: { enum: [...ROLES] }, days: { type: "integer", minimum: 1, maximum: MAX_INVITE_DAYS }, uses: { type: "integer", minimum: 1, maximum: 10_000 } },
        },
      },
    },
    async (request, reply) => {
      if (request.headers[WORKSPACE_HEADER] === undefined) throw new HttpError(400, `name the workspace in ${WORKSPACE_HEADER}`);
      const s = await session(request);
      if (!canInvite(s.role, request.body.role)) throw new HttpError(403, request.body.role === "owner" ? "only owners can invite owners" : "only owners and admins can invite people");
      const invite = await createInvite(pool, s.workspaceId, {
        role: request.body.role,
        createdBy: s.userId,
        ...(request.body.days === undefined ? {} : { days: request.body.days }),
        ...(request.body.uses === undefined ? {} : { maxUses: request.body.uses }),
      });
      reply.status(201);
      return { invite: { id: invite.id, role: request.body.role, expiresAt: invite.expiresAt.toISOString() }, link: `${publicUrl}/invite#${invite.secret}` };
    },
  );

  /**
   * The client's address, from the proxy's header. Without one, everyone would share one rate-limit bucket, so
   * production refuses the request; development, which has no proxy, shares one.
   */
  function clientAddress(request: FastifyRequest): string {
    const ip = request.headers[ipHeader];
    if (ip !== undefined && (typeof ip !== "string" || isIP(ip.trim()) === 0)) throw new HttpError(400, "the client address header is malformed");
    if (ip === undefined && production) throw new HttpError(400, "the client address header is missing; check the proxy's configuration");
    return ip === undefined ? "local" : ip.trim();
  }

  /**
   * Better Auth, on the routes in AUTH_ROUTES only. Fastify has already parsed and checked the JSON body, so a form
   * body never reaches it. The client's address must come from the proxy's header: without one, everyone would share
   * one rate-limit bucket, so production refuses the request.
   */
  async function forward(request: FastifyRequest, reply: FastifyReply) {
    clientAddress(request);
    const headers = headersOf(request);
    headers.delete("content-length");
    const init: RequestInit = { method: request.method, headers };
    if (request.method === "POST") {
      init.body = JSON.stringify(request.body ?? {});
      headers.set("content-type", "application/json");
    }
    const response = await auth.handler(new Request(new URL(request.url, publicUrl), init));
    reply.status(response.status);
    for (const [name, value] of response.headers) if (name !== "set-cookie" && name !== "content-length") reply.header(name, value);
    const cookies = response.headers.getSetCookie();
    if (cookies.length > 0) reply.header("set-cookie", cookies);
    return reply.send(await response.text());
  }

  for (const route of AUTH_ROUTES) {
    app.route({
      method: route.method,
      url: `${BASE_PATH}${route.path}`,
      ...(route.body ? { schema: { body: route.body } } : {}),
      // Sign-out carries no body.
      ...(route.method === "POST" && !route.body
        ? {
            preValidation: async (request: FastifyRequest) => {
              request.body ??= {};
            },
          }
        : {}),
      handler: async (request, reply) => {
        if (route.path === "/email-otp/send-verification-otp" && mail === null) throw new HttpError(503, "sign-in by code isn't set up on this server yet");
        if (route.path === "/sign-in/social" || route.path === "/callback/google") {
          if (google === null) throw new HttpError(503, "Google sign-in isn't set up on this server");
        }
        if (route.path === "/sign-in/social") {
          // The return address is ours, never the client's, and the app follows the URL itself rather than a redirect.
          const back = `${publicUrl}${GOOGLE_RETURN[(request.body as { next: keyof typeof GOOGLE_RETURN }).next]}`;
          request.body = { provider: "google", callbackURL: back, errorCallbackURL: back, disableRedirect: true };
        }
        if (route.path === "/email-otp/send-verification-otp" && !(await allowCodeRequest(pool, (request.body as { email: string }).email))) {
          throw new HttpError(429, "too many codes asked for this address; try again in an hour");
        }
        return forward(request, reply);
      },
    });
  }

  /**
   * The write endpoint (docs/design/m2-sync.md, "Writes"; M2 PR 8a): every row change from PowerSync's upload queue.
   * Every signed-in, well-formed request gets a 200 with one result per operation, even when all are refused; 400 is
   * for a malformed request and 401 for no session. Guests use it too: it names no workspace, each row does.
   */
  app.post("/api/sync/upload", { bodyLimit: MAX_BODY_BYTES }, async (request) => {
    const me = await accountOf(request);
    const { results } = await applyUpload(pool, me.id, parseUpload(request.body));
    return { results };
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
      // Accounts' sessions carry a role; M1's ids aren't accounts, so their pages have no recorded creator.
      return { page: await createPage(pool, s.workspaceId, request.body, s.role === undefined ? null : s.userId) };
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
