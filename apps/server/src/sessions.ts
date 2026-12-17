import { notifyAccess } from "@workspace/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";

/**
 * Where someone is signed in, and ending it (M7 PR 6b; docs/design/m7-6b-sessions.md). Sessions are Better Auth's rows
 * in auth.session. Ending one deletes the row and sends an access notice for its account, so apps/sync re-checks that
 * account's page connections and closes those whose session is gone. Nothing here returns a session's token, which is
 * the cookie's secret, or the address it signed in from.
 */

export type SessionView = {
  readonly id: string;
  readonly startedAt: string;
  readonly endsAt: string;
  /** "Firefox on macOS", or "A browser" when the user agent says nothing we know. */
  readonly browser: string;
  readonly current: boolean;
};

/** The signed-in account and the session the request came with. */
export type Current = { readonly userId: string; readonly sessionId: string };

const ID = /^[A-Za-z0-9_-]{1,100}$/;

const BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bEdg(?:e|A|iOS)?\//, "Edge"],
  [/\b(?:OPR|Opera)\//, "Opera"],
  [/\bFirefox\/|\bFxiOS\//, "Firefox"],
  [/\bCriOS\/|\bChrome\//, "Chrome"],
  [/\bVersion\/[\d.]+.*\bSafari\//, "Safari"],
];
const SYSTEMS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\biPhone\b/, "iPhone"],
  [/\biPad\b/, "iPad"],
  [/\bAndroid\b/, "Android"],
  [/\bCrOS\b/, "ChromeOS"],
  [/\bMac OS X\b|\bMacintosh\b/, "macOS"],
  [/\bWindows\b/, "Windows"],
  [/\bLinux\b/, "Linux"],
];

/** A short description of a browser from its user agent; the raw string never leaves the server. */
export function describeBrowser(userAgent: string | null | undefined): string {
  const ua = (userAgent ?? "").slice(0, 1000);
  const browser = BROWSERS.find(([pattern]) => pattern.test(ua))?.[1];
  const system = SYSTEMS.find(([pattern]) => pattern.test(ua))?.[1];
  if (browser !== undefined && system !== undefined) return `${browser} on ${system}`;
  return browser ?? (system === undefined ? "A browser" : `A browser on ${system}`);
}

/** The account's live sessions, newest first. */
export async function listSessions(pool: pg.Pool, current: Current, now = new Date()): Promise<SessionView[]> {
  const { rows } = await pool.query<{ id: string; createdAt: Date; expiresAt: Date; userAgent: string | null }>(
    'SELECT id, "createdAt", "expiresAt", "userAgent" FROM auth."session" WHERE "userId" = $1 AND "expiresAt" > $2 ORDER BY "createdAt" DESC, id',
    [current.userId, now],
  );
  return rows.map((r) => ({ id: r.id, startedAt: r.createdAt.toISOString(), endsAt: r.expiresAt.toISOString(), browser: describeBrowser(r.userAgent), current: r.id === current.sessionId }));
}

/** Ends one of the account's own sessions; false if it has none by that id. */
export async function endSession(pool: pg.Pool, userId: string, sessionId: string): Promise<boolean> {
  if (!ID.test(sessionId)) return false;
  const ended = await pool.query('DELETE FROM auth."session" WHERE id = $1 AND "userId" = $2', [sessionId, userId]);
  if (ended.rowCount === 0) return false;
  await notifyAccess(pool, { users: [userId] });
  return true;
}

/** Ends every session of the account, or every other one when `keep` names the one to keep. Returns how many ended. */
export async function endSessions(pool: pg.Pool, userId: string, keep: string | null): Promise<number> {
  const ended = await pool.query('DELETE FROM auth."session" WHERE "userId" = $1 AND ($2::text IS NULL OR id <> $2)', [userId, keep]);
  if ((ended.rowCount ?? 0) > 0) await notifyAccess(pool, { users: [userId] });
  return ended.rowCount ?? 0;
}

/**
 * For the operator (`admin sign-out`): ends every session of the account with this address, or of everyone when it's
 * null. Returns how many sessions ended and how many accounts had them.
 */
export async function endSessionsOf(pool: pg.Pool, email: string | null): Promise<{ sessions: number; accounts: number }> {
  const { rows } = await pool.query<{ userId: string }>(
    email === null
      ? 'DELETE FROM auth."session" RETURNING "userId"'
      : 'DELETE FROM auth."session" s USING auth."user" u WHERE u.id = s."userId" AND u.email = $1 RETURNING s."userId"',
    email === null ? [] : [email.trim().toLowerCase()],
  );
  const users = [...new Set(rows.map((r) => r.userId))];
  if (users.length > 0) await notifyAccess(pool, { users });
  return { sessions: rows.length, accounts: users.length };
}

export type SessionDeps = {
  readonly pool: pg.Pool;
  /** The signed-in account and its session; throws a 401 without one. */
  readonly current: (request: FastifyRequest) => Promise<Current>;
  /** Expires the session cookie on this answer, for when the request's own session was ended. */
  readonly clearCookie: (reply: FastifyReply) => void;
  readonly now?: () => Date;
};

class NotFound extends Error {
  readonly statusCode = 404;
}

/**
 * - `GET /api/account/sessions`: the signed-in account's live sessions.
 * - `DELETE /api/account/sessions/:id`: ends one of them; another account's is a 404, as a missing one.
 * - `POST /api/account/sessions/end-all` `{ keepThis }`: ends every other one, or all of them.
 *
 * No recent sign-in is asked for: ending sessions only takes access away, and whoever needs it most is the person whose
 * cookie was copied.
 */
export function registerSessions(app: FastifyInstance, deps: SessionDeps): void {
  const { pool } = deps;
  const now = deps.now ?? (() => new Date());

  app.get("/api/account/sessions", async (request, reply) => {
    const current = await deps.current(request);
    reply.header("cache-control", "no-store");
    return { sessions: await listSessions(pool, current, now()) };
  });

  app.delete<{ Params: { id: string } }>(
    "/api/account/sessions/:id",
    { schema: { params: { type: "object", required: ["id"], properties: { id: { type: "string", minLength: 1, maxLength: 100 } } } } },
    async (request, reply) => {
      const current = await deps.current(request);
      if (!(await endSession(pool, current.userId, request.params.id))) throw new NotFound("no such session");
      if (request.params.id === current.sessionId) deps.clearCookie(reply);
      return reply.status(204).send();
    },
  );

  app.post<{ Body: { keepThis: boolean } }>(
    "/api/account/sessions/end-all",
    { schema: { body: { type: "object", additionalProperties: false, required: ["keepThis"], properties: { keepThis: { type: "boolean" } } } } },
    async (request, reply) => {
      const current = await deps.current(request);
      const ended = await endSessions(pool, current.userId, request.body.keepThis ? current.sessionId : null);
      if (!request.body.keepThis) deps.clearCookie(reply);
      return { ended };
    },
  );
}
