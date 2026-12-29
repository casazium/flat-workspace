import { canInvite, ROLES, type Role } from "@workspace/access";
import { notifyAccess } from "@workspace/db";
import { bearer, DEV_POWERSYNC_SECRET, issueToken, LINK_AUDIENCE, POWERSYNC_AUDIENCE, TokenError, verifyToken } from "@workspace/tokens";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from "fastify";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import type pg from "pg";
import { account, AccountError, CLEAR_CACHE, memberSession, pendingRedemption, redeem, REDEMPTION_MINUTES, startRedemption, type Session } from "./accounts.ts";
import { createInvite, InviteError, MAX_INVITE_DAYS, WORKSPACE_ID } from "./invites.ts";
import { BASE_PATH, CODE_DIGITS, createAuth, inviteCookieName } from "./better-auth.ts";
import { DEFAULT_IP_HEADER, DEFAULT_PUBLIC_URL, DEV_AUTH_SECRET, type GoogleConfig } from "./config.ts";
import { cookieValue as cookieOf } from "./cookies.ts";
import type { MailStatus } from "./mail-limit.ts";
import { MailError, memoryTransport, type Transport } from "./mail.ts";
import { applyUpload } from "./upload/apply.ts";
import { BadRequest, MAX_BODY_BYTES, parseUpload } from "./upload/parse.ts";
import type { StorageSummary } from "./compaction.ts";
import type { SyncStatus } from "./sync-watch.ts";
import { LinkLimiter, openLink } from "./links.ts";
import { ATTACHMENT_ID, AttachmentError, DEFAULT_QUOTA_BYTES, MAX_ATTACHMENT_BYTES, readAttachment, copyAttachment, saveAttachment, type Reader } from "./attachments/attachments.ts";
import { TooLarge, type FileStore } from "./attachments/files.ts";
import { SCANNING_OFF, type Scanning } from "./scan/scanning.ts";
import { disposition } from "./attachments/kind.ts";
import type { ExportFiles } from "./exports/files.ts";
import { ExportError } from "./exports/jobs.ts";
import { registerExports } from "./exports/routes.ts";
import type { ExportRunner } from "./exports/runner.ts";
import { ImportError } from "./imports/jobs.ts";
import { OutOfOrder, type RawFiles } from "./imports/raw.ts";
import { HistoryError, registerHistory } from "./history.ts";
import type { Bodies } from "./imports/bodies.ts";
import { registerImports } from "./imports/routes.ts";
import type { ImportRunner } from "./imports/runner.ts";
import { registerSlack, SlackRefusal, type SlackService } from "./slack/routes.ts";
import { registerUnsubscribe } from "./unsubscribe.ts";
import { DEFAULT_RULES } from "./previews/address.ts";
import { fetchTitle } from "./previews/fetch.ts";
import { PreviewError, registerPreviews, type PreviewDeps } from "./previews/route.ts";
import { AiRefusal } from "./ai/meter.ts";
import { registerAi, type AiRouteDeps } from "./ai/route.ts";
import { registerTokens } from "./tokens/route.ts";
import { registerPlan } from "./plans/route.ts";
import { registerDeletion } from "./deletion/route.ts";
import { makeWorkspace, type NewWorkspace } from "./workspaces/make.ts";
import { endSession, registerSessions, type Current } from "./sessions.ts";
import { clampCode, clientKey, codeLimits, type Held, type Refusal } from "./codes.ts";
import type { StripeApi } from "./stripe/api.ts";
import type { Billing } from "./stripe/billing.ts";
import { registerStripeWebhook } from "./stripe/webhook.ts";
import { registerMcp } from "./mcp/route.ts";
import { ConsentRefusal, registerOAuth } from "./oauth/route.ts";
import { registerSecurityTxt } from "./security-txt.ts";
import { acceptTerms, hasAcceptedTerms, requireTerms, TermsError } from "./terms.ts";
import type { MetadataClients } from "./oauth/clients.ts";
import { TokenRefusal } from "./tokens/tokens.ts";
import { registerChat, type ChatDeps } from "./ai/chat.ts";
import { registerSearch, SearchError } from "./search/route.ts";
import { TemplateRequestError } from "./templates/copy.ts";
import { registerTemplates } from "./templates/route.ts";
import { registerTrash } from "./trash/route.ts";
import { TrashError } from "./trash/trash.ts";

/**
 * The API (docs/design/m2-sync.md): accounts and invites, sync tokens for `apps/sync` and PowerSync, the upload
 * endpoint for row writes, and read-only links. M1's invite sign-in, sessions and REST page routes are gone (PR 13a):
 * pages are read from synced rows and written through the upload endpoint.
 *
 * Better Auth's sessions are httpOnly, SameSite=Lax cookies, so another site can't send them with a POST, and only JSON
 * bodies are accepted, so a plain HTML form can't post to the API either. A route scoped to one workspace takes it from
 * the `x-workspace-id` header, which must name one of the account's memberships. A custom header also means another
 * site's script can't send the request without a CORS preflight, which is refused.
 */
export type AppOptions = {
  pool: pg.Pool;
  tokenSecret: string;
  /** Signs PowerSync's tokens (M7 PR 6f; decision 0096); development's own when not given, and required in production. */
  powersyncSecret?: string;
  production: boolean;
  /** Fastify's logger: on, off, or with options (a test reads what is logged through `stream`). */
  logger?: boolean | { level?: string; stream?: { write: (line: string) => void } };
  publicUrl?: string;
  authSecret?: string;
  ipHeader?: string;
  /** null runs without sign-in mail: code requests are answered 503. */
  mail?: Transport | null;
  onMailError?: (error: unknown) => void;
  /** How email is going, for the account whose address is `email`: whoever runs the server (decision 0139). */
  mailWatch?: { email: string; status: () => Promise<MailStatus> } | null;
  /** Google sign-in's client (M2 PR 7); without it, Google sign-in is answered 503. */
  google?: GoogleConfig | null;
  /** The latest measure of PowerSync's storage (compaction.ts, M2 PR 9c), or null when it isn't measured. */
  storageHealth?: () => StorageSummary | null;
  /** Whether row sync moves (sync-watch.ts, decision 0186), or null when nothing watches it. */
  syncStatus?: () => SyncStatus | null;
  /** Whether removed files are being deleted (decision 0151), for the operator's health check: easily left off after a restore. */
  removedFiles?: boolean;
  /** How many link lookups each client address may make (M2 PR 12b). */
  linkLimiter?: LinkLimiter;
  /** Told how many rows of databases each upload wrote, for a compaction after bulk writes (compaction.ts, M3 PR 2). */
  onRowsWritten?: (rows: number) => void;
  /** Where attachments' bytes are kept (M4 PR 1); null answers attachment routes with 503. */
  files?: FileStore | null;
  /** Whether people make workspaces themselves (decision 0129); on unless it says not. */
  newWorkspaces?: boolean;
  /** Checking files for malware (M7 PR 6c); off when not given. */
  scanning?: Scanning;
  /** The largest file one upload may be, and what one workspace may store. */
  attachmentLimits?: { maxBytes: number; quotaBytes: number };
  /** Import jobs' uploads (M4 PR 2), beside the attachments; null answers the import routes with 503. */
  imports?: { raw: RawFiles; runner: ImportRunner | null } | null;
  /** Export jobs' files, beside the attachments (decision 0120); null answers the export routes with 503. */
  exports?: { files: ExportFiles; runner: ExportRunner | null } | null;
  /** Page bodies through apps/sync: restoring a version (M5 PR 4) and chat's reads and changes (M6); null answers those with 503. */
  bodies?: Pick<Bodies, "restore" | "read" | "edit"> | null;
  /** Slack (M5 PR 5); null answers its routes with 503, and the members screen leaves it out. */
  slack?: SlackService | null;
  /** Stripe (M7 PR 2; decision 0089): the API and what keeps plans in step with it. null leaves billing off. */
  billing?: { stripe: StripeApi; billing: Billing } | null;
  /** How many searches each person may make (M1b PR 2); 60 a minute unless a test says otherwise. */
  searchLimiter?: LinkLimiter;
  /** Template copies per person (M1b PR 4); tests pass a looser one. */
  templateLimiter?: LinkLimiter;
  /** Link cards' titles (M1b PR 3): off with LINK_PREVIEWS=off; tests give their own fetch and timing. */
  linkPreviews?: Pick<PreviewDeps, "enabled" | "fetch" | "answerMs" | "maxAtOnce">;
  /** AI (M6 PR 1): the server's AI settings; tests give their own provider and clock. Off unless configured. */
  ai?: Pick<AiRouteDeps, "config" | "providerFor" | "now" | "checkLimiter"> & Pick<ChatDeps, "answerMs">;
  /** Where OAuth clients' metadata documents come from (M6 PR 4a); tests give their own instead of the network. */
  oauthDocuments?: MetadataClients;
  /** security.txt's Contact (decision 0101); null or absent serves none. */
  securityContact?: string | null;
};

/** AI with nothing configured: managed AI off, no own keys, the default cap. */
export const AI_OFF: AiRouteDeps["config"] = { managedKey: null, keyKey: null, workspaceCapMicros: 10_000_000, budgetMicros: null, personDayMicros: 5_000_000, answerMicros: 500_000, paidDefaultMicros: 50_000_000, paidMaxMicros: 500_000_000, compBudgetMicros: null, endpointPorts: [], privateEndpoints: false, standin: false };

export const WORKSPACE_HEADER = "x-workspace-id";
/**
 * The only Better Auth routes the API forwards, each with a body schema that refuses unknown fields. Everything else
 * under /api/auth, its password, account-linking and profile routes included, is a 404.
 */
const email = { type: "string", minLength: 3, maxLength: 254 };
export const AUTH_ROUTES: ReadonlyArray<{ method: "GET" | "POST"; path: string; body?: object }> = [
  { method: "POST", path: "/email-otp/send-verification-otp", body: { type: "object", additionalProperties: false, required: ["email", "type"], properties: { email, type: { const: "sign-in" } } } },
  { method: "POST", path: "/sign-in/email-otp", body: { type: "object", additionalProperties: false, required: ["email", "otp"], properties: { email, otp: { type: "string", pattern: `^[0-9]{${CODE_DIGITS}}$` } } } },
  // Not get-session (M7 PR 6b): the app never asks it, and it answered with the session's token and address.
  { method: "POST", path: "/sign-out" },
  // Google (M2 PR 7). The app names where to return to, from a fixed list; the server fills in the rest (below).
  { method: "POST", path: "/sign-in/social", body: { type: "object", additionalProperties: false, required: ["provider", "next"], properties: { provider: { const: "google" }, next: { enum: ["workspace", "invite", "oauth"] } } } },
  { method: "GET", path: "/callback/google" },
];

/** Where the app is sent back to after Google, by the `next` it asked for; errors come back to the same place. */
// The OAuth consent screen (M6 PR 4a) keeps its request in the tab's sessionStorage, so Google's return carries none.
export const GOOGLE_RETURN = { workspace: "/", invite: "/invite?resume", oauth: "/oauth/authorize?resume" } as const;

/** Sync tokens live 15 minutes; the web app asks for a new one before that. */
export const SYNC_TOKEN_S = 15 * 60;

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

const text = (maxLength: number, minLength = 0) => ({ type: "string", minLength, maxLength });

/**
 * The logger's options, with each request logged by its path alone (M7 PR 6): query strings carry secrets that must not
 * reach a log, such as an unsubscribe link's token and Google's code and state on the way back from signing in.
 */
export function logOptions(logger: AppOptions["logger"]): Exclude<FastifyServerOptions["logger"], undefined> {
  if (logger === false || logger === undefined) return false;
  const serializers = {
    req: (req: FastifyRequest) => ({ method: req.method, url: req.url.split("?", 1)[0] ?? "", host: req.host, remoteAddress: req.ip }),
  };
  return logger === true ? { serializers } : { ...logger, serializers };
}

export function buildApp({
  pool,
  tokenSecret,
  powersyncSecret,
  production,
  logger = false,
  publicUrl = DEFAULT_PUBLIC_URL,
  authSecret = DEV_AUTH_SECRET,
  ipHeader = DEFAULT_IP_HEADER,
  mail = memoryTransport(),
  onMailError,
  mailWatch = null,
  google = null,
  storageHealth = () => null,
  syncStatus = () => null,
  removedFiles = false,
  linkLimiter = new LinkLimiter(),
  onRowsWritten = () => {},
  files = null,
  newWorkspaces = true,
  attachmentLimits = { maxBytes: MAX_ATTACHMENT_BYTES, quotaBytes: DEFAULT_QUOTA_BYTES },
  imports = null,
  exports = null,
  bodies = null,
  slack = null,
  billing = null,
  searchLimiter,
  templateLimiter,
  linkPreviews = { enabled: true },
  ai = { config: AI_OFF },
  oauthDocuments,
  scanning = SCANNING_OFF,
  securityContact = null,
}: AppOptions): FastifyInstance {
  const mailOff: Transport = { send: () => Promise.reject(new MailError("sign-in mail is off")) };
  const codes = codeLimits(pool, authSecret);
  const auth = createAuth({ pool, secret: authSecret, publicUrl, production, ipHeader, mail: mail ?? mailOff, google, codes, ...(onMailError ? { onMailError } : {}) });
  // Unknown fields are refused rather than dropped, and nothing is coerced: "123" is not a title of 123.
  if (production && powersyncSecret === undefined) throw new RangeError("PowerSync's token secret is required in production");
  const powersyncKey = powersyncSecret ?? DEV_POWERSYNC_SECRET;
  const app = Fastify({ logger: logOptions(logger), bodyLimit: 64 * 1024, ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } });
  // text/plain is a type a cross-site form may send; only application/json is parsed.
  app.removeContentTypeParser("text/plain");

  // Fastify's own answer to an unknown path logs the whole address, query string and all (M7 PR 6): an old or mistyped
  // link can carry a token there. This one logs nothing and names no path.
  app.setNotFoundHandler((_request, reply) => reply.status(404).send({ error: "not found" }));
  app.setErrorHandler((error: Error & { statusCode?: number; validation?: unknown }, request, reply) => {
    if (error instanceof BadRequest) return reply.status(400).send({ error: error.message });
    if (error instanceof InviteError) return reply.status(403).send({ error: error.message });
    if (error instanceof AccountError) return reply.status(error.status).send({ error: error.message });
    if (error instanceof TermsError) return reply.status(error.status).send({ error: error.message });
    // Our own refusals say what they mean, a 503 included; only unexpected errors become "internal error".
    if (error instanceof HttpError) return reply.status(error.statusCode).send({ error: error.message });
    if (error instanceof AttachmentError) return reply.status(error.status).send({ error: error.message });
    if (error instanceof TooLarge) return reply.status(413).send({ error: error.message });
    if (error instanceof ExportError) return reply.status(error.status).send({ error: error.message });
    if (error instanceof ImportError) return reply.status(error.status).send({ error: error.message });
    if (error instanceof SlackRefusal) return reply.status(error.status).send({ error: error.message });
    if (error instanceof HistoryError) return reply.status(error.status).send({ error: error.message });
    if (error instanceof SearchError) return reply.status(error.status).send({ error: error.message });
    if (error instanceof PreviewError) return reply.status(error.status).send({ error: error.message });
    if (error instanceof TemplateRequestError) return reply.status(error.status).send({ error: error.message });
    if (error instanceof AiRefusal) return reply.status(error.status).send({ error: error.message, code: error.code });
    if (error instanceof TrashError) return reply.status(error.status).send({ error: error.message, code: error.code });
    if (error instanceof TokenRefusal) return reply.status(error.status).send({ error: error.message });
    if (error instanceof ConsentRefusal) return reply.status(error.status).send({ error: error.message });
    if (error instanceof OutOfOrder) return reply.status(409).send({ error: error.message, received: error.received });
    // Our own RangeErrors are bad input; Fastify's (a body over the limit) carry their own status.
    if (error instanceof RangeError && error.statusCode === undefined) return reply.status(400).send({ error: error.message });
    const status = error.statusCode ?? 500;
    if (status >= 500) {
      request.log.error(error);
      return reply.status(500).send({ error: "internal error" });
    }
    return reply.status(status).send({ error: error.message });
  });

  const headersOf = (request: FastifyRequest): Headers => {
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    return headers;
  };

  /** The signed-in account, from Better Auth's session cookie. Nothing refreshes it, so it ends 7 days after sign-in (M7 PR 6). */
  async function accountOf(request: FastifyRequest): Promise<{ id: string; email: string; sessionId: string }> {
    const found = await auth.api.getSession({ headers: headersOf(request), query: { disableRefresh: true } });
    if (found === null) throw new HttpError(401, "sign in first");
    return { id: found.user.id, email: found.user.email, sessionId: found.session.id };
  }

  /** The session a request's cookie names, if it's live; Better Auth checks the cookie's signature first. */
  async function sessionOf(request: FastifyRequest): Promise<Current | null> {
    const found = await auth.api.getSession({ headers: headersOf(request), query: { disableRefresh: true } });
    return found === null ? null : { userId: found.user.id, sessionId: found.session.id };
  }
  async function currentSession(request: FastifyRequest): Promise<Current> {
    const found = await sessionOf(request);
    if (found === null) throw new HttpError(401, "sign in first");
    return found;
  }
  /** Better Auth's session cookie, by its name in this mode (decision 0018). */
  const SESSION_COOKIE = `${production ? "__Secure-" : ""}better-auth.session_token`;
  // Ending this browser's own session from the list clears its HTTP cache too, as signing out does (M7 PR 6d).
  const clearSessionCookie = (reply: FastifyReply) =>
    reply.header("set-cookie", `${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${production ? "; Secure" : ""}`).header("clear-site-data", CLEAR_CACHE);

  /** The signed-in account with when its session began, for what needs a recent sign-in (deleting the account). */
  async function signedIn(request: FastifyRequest): Promise<{ id: string; signedInAt: Date }> {
    const found = await auth.api.getSession({ headers: headersOf(request), query: { disableRefresh: true } });
    if (found === null) throw new HttpError(401, "sign in first");
    return { id: found.user.id, signedInAt: new Date(found.session.createdAt) };
  }

  /**
   * The signed-in account in the workspace the header names, with its role there. Signing in comes first, so a request
   * without a session is a 401 whatever its header.
   */
  async function session(request: FastifyRequest): Promise<Session & { role: Role; sessionId: string }> {
    const me = await accountOf(request);
    const workspace = request.headers[WORKSPACE_HEADER];
    if (workspace === undefined) throw new HttpError(400, `name the workspace in ${WORKSPACE_HEADER}`);
    if (typeof workspace !== "string" || !WORKSPACE_ID.test(workspace)) throw new HttpError(400, `${WORKSPACE_HEADER} must name one workspace`);
    const member = await memberSession(pool, me.id, workspace);
    // The same answer for a workspace that doesn't exist and one you aren't in.
    if (member === null) throw new HttpError(404, "no such workspace");
    return { ...member, sessionId: me.sessionId };
  }

  /**
   * For the deployment's health checks and the operator (M2 PR 9c): whether the database answers, and PowerSync's
   * storage as last measured. Totals only, never a bucket's name, which would name a workspace or a person; and only
   * to a request from inside the deployment.
   */
  app.get("/api/health", async (request, reply) => {
    const database = await pool.query("SELECT 1").then(
      () => true,
      () => false,
    );
    const status = { ok: database, database: database ? "up" : "down" };
    // The rest is for the operator, asking from inside the deployment (the container's health check, `docker exec`):
    // the proxy sets the client address header on every request it passes, so one carrying it came from outside, and
    // isn't told whether files are being scanned or how PowerSync's storage stands.
    if (request.headers[ipHeader] !== undefined) return reply.status(database ? 200 : 503).send(status);
    // The scanner's state as last probed in the background (M7 PR 6c): it never changes the status, which only the
    // database decides, so a scanner reloading its signatures doesn't make the server unhealthy.
    return reply.status(database ? 200 : 503).send({ ...status, powersync: storageHealth(), malwareScanner: scanning.state(), removedFiles: removedFiles ? "on" : "off" });
  });

  /**
   * For an uptime service: whether changes to rows reach devices (decision 0186). Apart from /api/health, which the
   * deployment's own check asks: a stopped sync mustn't take the API down with it. Not watched isn't well, so a monitor
   * pointed at a server that can't tell says so. The figures are only for a request from inside, as above.
   */
  app.get("/api/health/sync", async (request, reply) => {
    const status = syncStatus();
    const ok = status !== null && status.state !== "stalled";
    const answer = { ok, sync: status?.state ?? "unwatched" };
    const inside = request.headers[ipHeader] === undefined && status !== null;
    return reply.status(ok ? 200 : 503).send(inside ? { ...answer, waitedS: status.waitedS, passedAt: status.passedAt } : answer);
  });

  // The token names only the user (M2 PR 6a), and apps/sync decides each page from their membership and shares, so a
  // guest's token opens only the pages shared with them.
  app.post("/api/session/token", async (request) => {
    const s = await session(request);
    const now = Date.now();
    // With the session it came from (M7 PR 6b), so apps/sync closes this browser's connections when that session ends.
    const token = issueToken({ sub: s.userId, name: s.userName }, { secret: tokenSecret, lifetimeS: SYNC_TOKEN_S, now, sid: s.sessionId });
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
    const token = issueToken({ sub: me.id, name }, { secret: powersyncKey, audience: POWERSYNC_AUDIENCE, lifetimeS: SYNC_TOKEN_S, now });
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

  // --- Accounts (M2 PR 5a) ---

  // __Host- in production, which needs Path=/ and Secure (M7 PR 6); development keeps the bare name over plain HTTP.
  const INVITE_COOKIE = inviteCookieName(production);
  const inviteCookie = (secret: string, maxAgeS: number) =>
    `${INVITE_COOKIE}=${secret}; Path=${production ? "/" : "/api"}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${production ? "; Secure" : ""}`;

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

  /**
   * Step 2: the signed-in account joins the workspace. The name others see is required the first time, and so is
   * accepting the beta terms in force (`terms`, its version; decision 0107).
   */
  app.post<{ Body: { name?: string; terms?: string } }>(
    "/api/invites/redeem",
    {
      preValidation: async (request) => {
        request.body ??= {};
      },
      schema: { body: { type: "object", additionalProperties: false, properties: { name: text(200, 1), terms: text(10, 10) } } },
    },
    async (request, reply) => {
      const me = await accountOf(request);
      await requireTerms(pool, me.id, request.body.terms);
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
    const found = await account(pool, me.id, me.email);
    // Only for whoever runs the server. If it can't be read, null says so, and the app asks again.
    const watching = mailWatch !== null && me.email.toLowerCase() === mailWatch.email.toLowerCase();
    const email = watching
      ? await mailWatch.status().catch((error: unknown) => {
          request.log.error({ err: error }, "server: reading the email counts failed");
          return null;
        })
      : null;
    return { ...found, ...(watching ? { mail: email } : {}), features: newWorkspaces ? [...found.features, "workspaces"] : found.features, termsAccepted: await hasAcceptedTerms(pool, me.id) };
  });

  /**
   * A workspace of the account's own, on Free, with it as the owner (decision 0129). `id` is the app's, kept when it
   * asks again; `displayName` is what others see, for an account that never chose one.
   */
  app.post<{ Body: NewWorkspace }>(
    "/api/workspaces",
    { schema: { body: { type: "object", additionalProperties: false, required: ["id", "name"], properties: { id: text(66, 1), name: text(1000, 1), displayName: text(200, 1) } } } },
    async (request, reply) => {
      const me = await accountOf(request);
      if (!newWorkspaces) throw new HttpError(403, "this server doesn't let people make workspaces: ask whoever runs it");
      await requireTerms(pool, me.id, undefined);
      const made = await makeWorkspace(pool, me.id, request.body);
      reply.status(201);
      return made;
    },
  );

  /** The signed-in account accepts the beta terms in force, by their version (decision 0107). */
  app.post<{ Body: { version: string } }>(
    "/api/terms/accept",
    { schema: { body: { type: "object", additionalProperties: false, required: ["version"], properties: { version: text(10, 10) } } } },
    async (request) => {
      const me = await accountOf(request);
      return { accepted: await acceptTerms(pool, me.id, request.body.version) };
    },
  );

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
    // A zone id ("fe80::1%eth0") passes isIP but names no client anyone else can see (M7 PR 6e).
    if (ip !== undefined && (typeof ip !== "string" || isIP(ip.trim()) === 0 || ip.includes("%"))) throw new HttpError(400, "the client address header is malformed");
    if (ip === undefined && production) throw new HttpError(400, "the client address header is missing; check the proxy's configuration");
    return ip === undefined ? "local" : ip.trim();
  }

  /**
   * Better Auth, on the routes in AUTH_ROUTES only. Fastify has already parsed and checked the JSON body, so a form
   * body never reaches it. The client's address must come from the proxy's header: without one, everyone would share
   * one rate-limit bucket, so production refuses the request.
   */
  async function forward(request: FastifyRequest, reply: FastifyReply, after?: (cookies: string[], answer: { status: number; body: string }) => Promise<void>) {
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
    const body = await response.text();
    // Signing out clears the browser's HTTP cache for the site, where answers and files read while signed in may be kept
    // (M7 PR 6d; V14.3.1).
    if (request.url.split("?", 1)[0] === `${BASE_PATH}/sign-out` && response.ok) reply.header("clear-site-data", CLEAR_CACHE);
    // The answer's headers are set already, so a failure here must not turn it into an error: the person is signed in
    // (or out) either way. It's logged; the old session then ends at its own time, as before PR 6b.
    if (after !== undefined) {
      try {
        await after(cookies, { status: response.status, body });
      } catch (error) {
        request.log.error({ err: error }, "server: ending the session a sign-in or sign-out replaced failed");
      }
    }
    // Better Auth's own limit (a few tries a minute per client) says only "try again later", with the wait in a header
    // the app doesn't read; the message says it (M7 PR 6e).
    if (response.status === 429) {
      const seconds = Math.max(1, Number(response.headers.get("x-retry-after")) || 60);
      return reply.send({ error: `too many tries; try again in ${seconds} ${seconds === 1 ? "second" : "seconds"}` });
    }
    // Code sign-in answers with the session's token as well as its cookie; the app reads neither (M7 PR 6b).
    if (request.url.split("?", 1)[0] === `${BASE_PATH}/sign-in/email-otp` && response.ok) return reply.send({});
    return reply.send(body);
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
        // Code requests and wrong codes are counted per address and client (M7 PR 6e; decision 0095), so one computer
        // can't keep someone from signing in.
        const refuse = (refusal: Refusal): never => {
          reply.header("retry-after", String(refusal.minutes * 60));
          throw new HttpError(429, refusal.message);
        };
        const codeEmail = route.path === "/email-otp/send-verification-otp" || route.path === "/sign-in/email-otp" ? (request.body as { email: string }).email : null;
        // Counted before Better Auth answers, and given back if it refused the request (its own limit, or a malformed address).
        let asked: Held | null = null;
        if (route.path === "/email-otp/send-verification-otp") {
          const counted = await codes.request(codeEmail!, clientKey(clientAddress(request)));
          if ("message" in counted) return refuse(counted);
          asked = counted;
        }
        // Signing out, or in again, ends a session: apps/sync is told, so that browser's page connections close now
        // rather than when their tokens expire. Signing in also ends the session the browser had, which Better Auth
        // leaves valid (M7 PR 6b). Success is a new session cookie, not the status: Google's callback redirects either way.
        const ends = route.path === "/sign-out" || route.path === "/sign-in/email-otp" || route.path === "/callback/google";
        const before = ends ? await sessionOf(request) : null;
        // A try of a code is held before Better Auth checks it, and given back unless it said the code was wrong.
        const held = route.path === "/sign-in/email-otp" ? await codes.guess((request.body as { email: string }).email, clientKey(clientAddress(request))) : null;
        if (held !== null && "message" in held) return refuse(held);
        let wrongCode = false;
        let refused = false;
        try {
          return await forward(request, reply, async (cookies, answered) => {
            wrongCode = answered.status === 400 && /"code"\s*:\s*"INVALID_OTP"/.test(answered.body);
            refused = answered.status >= 400;
            if (before === null) return;
            if (route.path === "/sign-out") {
              if (reply.statusCode < 300) await notifyAccess(pool, { users: [before.userId] });
              return;
            }
            const signedIn = cookies.some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`) && !cookie.startsWith(`${SESSION_COOKIE}=;`) && !/;\s*Max-Age=0\b/i.test(cookie));
            if (signedIn) await endSession(pool, before.userId, before.sessionId);
          });
        } finally {
          const giveBack = [held !== null && !wrongCode ? held : null, asked !== null && refused ? asked : null].filter((h) => h !== null);
          for (const h of giveBack) await h.release().catch((error: unknown) => request.log.error({ err: error }, "server: giving back a counted sign-in code request or try failed"));
          // Better Auth may have put a code's row back with a later end, or the send hook may have failed before its clamp.
          if (codeEmail !== null) await clampCode(pool, codeEmail).catch((error: unknown) => request.log.error({ err: error }, "server: ending a sign-in code at its life failed"));
        }
      },
    });
  }
  registerSessions(app, { pool, current: currentSession, clearCookie: clearSessionCookie });

  /**
   * The write endpoint (docs/design/m2-sync.md, "Writes"; M2 PR 8a): every row change from PowerSync's upload queue.
   * Every signed-in, well-formed request gets a 200 with one result per operation, even when all are refused; 400 is
   * for a malformed request and 401 for no session. Guests use it too: it names no workspace, each row does.
   * `x-changes-by` names whose changes these are: another account's get a 401 and nothing is applied, so they wait on
   * the device for their owner (decision 0121). Versions of the app before it don't send it.
   */
  app.post("/api/sync/upload", { bodyLimit: MAX_BODY_BYTES }, async (request) => {
    const me = await accountOf(request);
    const by = request.headers["x-changes-by"];
    if (by !== undefined && by !== encodeURIComponent(me.id)) throw new HttpError(401, "these changes were made by another account");
    const { results, rowWrites } = await applyUpload(pool, me.id, parseUpload(request.body));
    if (rowWrites > 0) onRowsWritten(rowWrites);
    return { results };
  });

  /**
   * Attachments (M4 PR 1; docs/design/m4-import.md, "Attachments"; decision 0060). An upload is the file's bytes as
   * `application/octet-stream`, a type no cross-site form can send, to a page the person may edit; its name travels in
   * the query. Reading needs a session that may read the page, or a read-only link's sync token in the Authorization
   * header for a link's viewer, never a token in the URL.
   */
  const fileStore = (): FileStore => {
    if (files === null) throw new HttpError(503, "file uploads aren't set up on this server");
    return files;
  };

  app.register(async (scope) => {
    // The body is streamed to the file store as it arrives; nothing buffers it whole. No other type is parsed here, so
    // JSON and form bodies get a 415.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("application/octet-stream", (_request, payload, done) => done(null, payload));
    scope.post<{ Querystring: { page: string; name?: string } }>(
      "/api/attachments",
      {
        bodyLimit: attachmentLimits.maxBytes + 1,
        schema: { querystring: { type: "object", additionalProperties: false, required: ["page"], properties: { page: text(200, 1), name: text(1000) } } },
      },
      async (request, reply) => {
        const store = fileStore();
        const me = await accountOf(request);
        const declared = Number(request.headers["content-length"]);
        if (Number.isFinite(declared) && declared > attachmentLimits.maxBytes) throw new TooLarge(`files may be at most ${attachmentLimits.maxBytes} bytes`);
        const saved = await saveAttachment(pool, store, {
          userId: me.id,
          pageId: request.query.page,
          name: request.query.name,
          body: request.body as Readable,
          ...attachmentLimits,
          scanning,
          // Never the file's name or bytes: who, where, and what clamd found.
          found: (f) => request.log.warn({ malware: f }, "an upload holds malware; refused"),
        });
        reply.status(201);
        return saved;
      },
    );
  });

  /** Who asks for a file: a read-only link's viewer, by its token, or a signed-in person. */
  const readerOf = async (request: FastifyRequest): Promise<Reader> => {
    const header = request.headers.authorization;
    if (header === undefined) return { kind: "user", userId: (await accountOf(request)).id };
    try {
      return { kind: "link", linkId: verifyToken(bearer(header), { secret: tokenSecret, audience: LINK_AUDIENCE }).sub };
    } catch (error) {
      if (error instanceof TokenError) throw new HttpError(401, "the link has expired; open it again");
      throw error;
    }
  };

  /** The version in page history a file is shown in, when it is: it may be the last to show it (decision 0159). */
  const versionOf = ({ version }: { version?: unknown }): string | null => (typeof version === "string" ? version : null);

  /**
   * Whether a file was found to hold malware (M7 PR 6c), for the page to say so where the file would be: the 403 a
   * download gets can't be read from an image or a download link. Answered to whoever may read the file, as it is.
   */
  app.get<{ Params: { id: string }; Querystring: { version?: unknown } }>("/api/attachments/:id/state", async (request, reply) => {
    const reader = await readerOf(request);
    const { malware } = await readAttachment(pool, fileStore(), reader, request.params.id, versionOf(request.query));
    reply.header("cache-control", "private, no-store");
    return { malware };
  });

  app.get<{ Params: { id: string }; Querystring: { version?: unknown } }>("/api/attachments/:id", async (request, reply) => {
    const store = fileStore();
    const reader = await readerOf(request);
    if (!ATTACHMENT_ID.test(request.params.id)) throw new AttachmentError(404, "attachment not found");
    const { attachment, malware, open } = await readAttachment(pool, store, reader, request.params.id, versionOf(request.query));
    // Before the ETag's 304 (M7 PR 6c): a browser holding a copy of a file later found infected can't keep it so.
    if (malware) throw new AttachmentError(403, "this file was found to hold malware, so it can't be downloaded");
    const etag = `"${attachment.hash}"`;
    reply.headers({
      // Checked with the server every time, so a revoked share or a trashed page stops it at once; an unchanged file
      // costs a 304.
      "cache-control": "private, no-cache",
      vary: "Cookie, Authorization",
      etag,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cross-origin-resource-policy": "same-origin",
      "content-disposition": disposition(attachment.mediaType, attachment.name),
    });
    if (request.headers["if-none-match"] === etag) return reply.status(304).send();
    reply.type(attachment.mediaType).header("content-length", String(attachment.size));
    return reply.send(await open());
  });

  /** A page's own copy of a file pasted on it (decision 0160). A JSON body, so no other site's form can ask. */
  app.post<{ Params: { id: string }; Body: { page: string } }>(
    "/api/attachments/:id/copies",
    { schema: { body: { type: "object", additionalProperties: false, required: ["page"], properties: { page: text(200, 1) } } } },
    async (request) => {
      const store = fileStore();
      const me = await accountOf(request);
      return copyAttachment(pool, store, { id: request.params.id, userId: me.id, pageId: request.body.page, ...attachmentLimits, scanning, found: (f) => request.log.warn({ malware: f }, "a pasted file holds malware; refused") });
    },
  );

  /** Import jobs (M4 PR 2; docs/design/m4-import.md, "Jobs"; decision 0061). */
  registerImports(app, { pool, raw: imports?.raw ?? null, runner: imports?.runner ?? null, quotaBytes: attachmentLimits.quotaBytes, account: accountOf, session });

  /** Whole-workspace exports (decision 0120). */
  registerExports(app, { pool, exports: exports?.files ?? null, runner: exports?.runner ?? null, account: accountOf, session });

  /** Page history (M5 PR 4; decision 0068). */
  registerHistory(app, { pool, bodies, account: accountOf });

  /** Connecting a workspace to Slack (M5 PR 5; decision 0069). */
  registerSlack(app, { pool, slack, publicUrl, secret: authSecret, account: accountOf, session });
  registerAi(app, { pool, session, ownHost: new URL(publicUrl).hostname.toLowerCase(), ...ai });
  registerTokens(app, { pool, session });
  registerPlan(app, { pool, session, freeStorageBytes: attachmentLimits.quotaBytes, billing: billing?.billing ?? null });
  registerDeletion(app, { pool, session, signedIn, billing: billing?.billing ?? null });
  registerStripeWebhook(app, { pool, stripe: billing?.stripe ?? null, billing: billing?.billing ?? null });
  registerMcp(app, { pool, bodies: bodies ?? undefined, publicUrl });
  registerSecurityTxt(app, { contact: securityContact, publicUrl });
  registerOAuth(app, { pool, publicUrl, account: accountOf, clientAddress, ...(oauthDocuments === undefined ? {} : { documents: oauthDocuments }) });
  // Chat reads and changes page text through the page service, as the person; without it those tools say so.
  registerChat(app, { pool, session, ownHost: new URL(publicUrl).hostname.toLowerCase(), bodies: bodies ?? undefined, ...ai });

  /** The unsubscribe link in notification emails (M5 PR 3; decision 0067): no session, only its own signed token. */
  registerUnsubscribe(app, { pool, secret: authSecret });

  /** Starting a page from a template (M1b PR 4; decision 0075). */
  registerTemplates(app, { pool, session, onRowsWritten, ...(templateLimiter === undefined ? {} : { limiter: templateLimiter }) });
  /** Deleting pages in the trash for good (decision 0164). */
  registerTrash(app, { pool, session, onRowsWritten });
  /** Search (M1b PR 2; decision 0073): words in the body, access checked in the statement that matches. */
  registerSearch(app, { pool, session, ...(searchLimiter === undefined ? {} : { limiter: searchLimiter }) });
  // Never our own site: a card linking to it is a card, not a request to ourselves.
  const ownHost = new URL(publicUrl).hostname.toLowerCase();
  registerPreviews(app, {
    pool,
    session,
    fetch: (url, timeoutMs) => fetchTitle(url, { timeoutMs, rules: { ...DEFAULT_RULES, ownHost } }),
    log: (message) => app.log.info(message),
    ...linkPreviews,
  });

  return app;
}
