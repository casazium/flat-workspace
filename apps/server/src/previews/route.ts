import type { Role } from "@workspace/access";
import { loadPageAccess } from "@workspace/db/access";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import { FETCH_TIMEOUT_MS, fetchTitle, PreviewFailed } from "./fetch.ts";

/**
 * `POST /api/link-preview` (M1b PR 3; docs/design/m1b-workspace.md, "Link previews"; decision 0074): the title of the
 * page at a web address, read once by our server for a link card being made. The device writes it into the page as
 * the person's own edit; nothing here touches the page.
 *
 * - Only someone who can edit the page may ask, at most REQUESTS_PER_HOUR an hour, counted in the database.
 * - Every failure is the same answer, `{ title: null }`, given ANSWER_MS after the request came in, so how long an
 *   address took, or why it failed, can't be used to map a network.
 * - At most MAX_AT_ONCE fetches run at once on a server; a request beyond that is a failure like any other.
 */
export class PreviewError extends Error {
  override name = "PreviewError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const REQUESTS_PER_HOUR = 30;
export const MAX_AT_ONCE = 5;
/** When every failure is answered, from the request's arrival: as long as a fetch may take. */
export const ANSWER_MS = FETCH_TIMEOUT_MS;
/** The longest address asked about. */
export const MAX_URL_LENGTH = 2_048;

/** Counts a request against the person's hour; false when they've had REQUESTS_PER_HOUR already. */
export async function takeRequest(pool: pg.Pool, userId: string, perHour = REQUESTS_PER_HOUR): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    // One person's requests one at a time, so two at once can't both take the last of the hour.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('link-preview:' || $1))", [userId]);
    await client.query("DELETE FROM app.link_preview_request WHERE at < now() - interval '1 hour'");
    const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM app.link_preview_request WHERE user_id = $1", [userId]);
    const allowed = rows[0]!.n < perHour;
    if (allowed) await client.query("INSERT INTO app.link_preview_request (user_id) VALUES ($1)", [userId]);
    await client.query("COMMIT");
    return allowed;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export type PreviewDeps = {
  pool: pg.Pool;
  session: (request: FastifyRequest) => Promise<{ userId: string; workspaceId: string; role: Role }>;
  /** False when whoever runs the server turned previews off (LINK_PREVIEWS=off). */
  enabled: boolean;
  /** Reads a title within `timeoutMs`, or throws. */
  fetch?: (url: string, timeoutMs: number) => Promise<string>;
  answerMs?: number;
  maxAtOnce?: number;
  /** Told why a fetch failed, never the address. */
  log?: (message: string) => void;
};

const sleep = (ms: number) => new Promise((done) => setTimeout(done, Math.max(0, ms)));

export function registerPreviews(app: FastifyInstance, { pool, session, enabled, fetch = (url, timeoutMs) => fetchTitle(url, { timeoutMs }), answerMs = ANSWER_MS, maxAtOnce = MAX_AT_ONCE, log = () => {} }: PreviewDeps): void {
  let running = 0;
  app.post<{ Body: { pageId: string; url: string } }>(
    "/api/link-preview",
    {
      schema: {
        body: {
          type: "object",
          additionalProperties: false,
          required: ["pageId", "url"],
          properties: { pageId: { type: "string", minLength: 1, maxLength: 200 }, url: { type: "string", minLength: 1, maxLength: MAX_URL_LENGTH } },
        },
      },
    },
    async (request, reply) => {
      const arrived = Date.now();
      if (!enabled) throw new PreviewError(404, "link previews are turned off on this server");
      const s = await session(request);
      const level = await loadPageAccess(pool, s.userId, request.body.pageId);
      if (level === "none") throw new PreviewError(404, "page not found");
      if (level !== "edit") throw new PreviewError(403, "you can only view this page");
      if (!(await takeRequest(pool, s.userId))) throw new PreviewError(429, `at most ${REQUESTS_PER_HOUR} link titles an hour; the card keeps its address`);
      void reply.header("cache-control", "no-store");
      let title: string | null = null;
      if (running < maxAtOnce) {
        running++;
        try {
          // Within the time left before the answer, so a fetch that times out is answered no later than one refused at once.
          title = await fetch(request.body.url, Math.max(1, arrived + answerMs - Date.now()));
        } catch (error) {
          log(`link preview: ${error instanceof PreviewFailed ? error.reason : "error"}`);
        } finally {
          running--;
        }
      } else {
        log("link preview: too many at once");
      }
      if (title === null) await sleep(arrived + answerMs - Date.now());
      return { title };
    },
  );
}
