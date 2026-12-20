import { loadPageAccess } from "@workspace/db/access";
import { bodyDoc, listVersions, readVersion, wasReimported, type Version, type VersionAgent, type VersionKind } from "@workspace/sync/history";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { Bodies } from "./imports/bodies.ts";
import { LinkLimiter } from "./links.ts";
import { applyUpload } from "./upload/apply.ts";
import { parseUpload } from "./upload/parse.ts";

/**
 * Page history (M5 PR 4; docs/design/m5-comments.md, "Page history"; decision 0068): the versions the page service
 * keeps of a page, listed, read and restored by anyone who can edit it. An old version may hold what was taken out of
 * the page before someone was given it, so people who can only view or comment see none.
 *
 * A restore goes through the page service like the person's own edit, so editors that have the page open see it, and
 * the page as it was is kept as a version first: restoring that one undoes it.
 */
export class HistoryError extends Error {
  override name = "HistoryError";
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const VERSIONS_PAGE = 50;
const VERSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const GONE = () => new HistoryError(404, "that version isn't kept any more");

/** Someone who edited: their name where the reader may know it. `deleted`: their account is gone (M7 PR 4). */
export type VersionAuthor = { id: string | null; name: string | null; deleted?: true };
/** `agent`, on an agent's version (M6 PR 2b): how the agent was reached, chat or MCP, and the API token's name. */
export type VersionView = { id: string; takenAt: string; kind: VersionKind; title: string | null; authors: VersionAuthor[]; agent?: VersionAgent };
export type VersionBody = VersionView & { doc: object };
export type RestoreOutcome = { outcome: "restored" | "same" };

type Page = { workspaceId: string; title: string; guest: boolean };

/** The page as the asker sees it, if they may edit it; otherwise the refusal they get. */
async function editablePage(pool: pg.Pool, userId: string, pageId: string): Promise<Page> {
  const level = await loadPageAccess(pool, userId, pageId);
  if (level === "none") throw new HistoryError(404, "page not found");
  if (level !== "edit") throw new HistoryError(403, "only people who can edit a page see its history");
  const { rows } = await pool.query<{ workspace_id: string; title: string; guest: boolean }>(
    "SELECT p.workspace_id, p.title, m.role = 'guest' AS guest FROM app.page p JOIN app.workspace_member m ON m.workspace_id = p.workspace_id AND m.user_id = $2 WHERE p.id = $1",
    [pageId, userId],
  );
  const page = rows[0];
  // Deleted, or the person removed, since the check above.
  if (page === undefined) throw new HistoryError(404, "page not found");
  return { workspaceId: page.workspace_id, title: page.title, guest: page.guest };
}

/** The versions as the asker may see them: a guest isn't told who the other guests are (M2, decision 7). */
async function viewsOf(pool: pg.Pool, page: Page, userId: string, versions: readonly Version[]): Promise<VersionView[]> {
  const { rows } = await pool.query<{ user_id: string; name: string | null; role: string }>("SELECT user_id, name, role FROM app.workspace_member WHERE workspace_id = $1 AND user_id = ANY($2)", [
    page.workspaceId,
    [...new Set(versions.flatMap((v) => v.authors))],
  ]);
  const people = new Map(rows.map((r) => [r.user_id, r]));
  // An author with no membership is one whose account was deleted, or an id no account ever had. A membership outlives
  // a removal, so a removed member isn't one.
  const unknown = [...new Set(versions.flatMap((v) => v.authors))].filter((id) => !people.has(id));
  const existing = unknown.length === 0 ? new Set<string>() : new Set((await pool.query<{ id: string }>('SELECT id FROM auth."user" WHERE id = ANY($1)', [unknown])).rows.map((r) => r.id));
  const authorOf = (id: string): VersionAuthor => {
    const person = people.get(id);
    if (person === undefined) return existing.has(id) ? { id: null, name: null } : { id: null, name: null, deleted: true };
    return page.guest && person.role === "guest" && id !== userId ? { id: null, name: null } : { id, name: person.name };
  };
  return versions.map((v) => {
    const authors = v.authors.map(authorOf);
    // A token's name can say whose it is: it is shown only where its author is.
    const agent = v.agent === undefined ? undefined : authors.some((a) => a.id === null) ? { ...v.agent, name: null } : v.agent;
    return { id: v.id, takenAt: v.takenAt.toISOString(), kind: v.kind, title: v.title, authors, ...(agent === undefined ? {} : { agent }) };
  });
}

export async function pageHistory(pool: pg.Pool, userId: string, pageId: string, after: string | null): Promise<{ versions: VersionView[]; more: boolean }> {
  const page = await editablePage(pool, userId, pageId);
  const found = await listVersions(pool, pageId, { after, limit: VERSIONS_PAGE + 1 });
  return { versions: await viewsOf(pool, page, userId, found.slice(0, VERSIONS_PAGE)), more: found.length > VERSIONS_PAGE };
}

/** A version's body, as our document's JSON. */
async function bodyOf(pool: pg.Pool, pageId: string, versionId: string): Promise<{ version: Version; doc: object }> {
  const version = VERSION_ID.test(versionId) ? await readVersion(pool, pageId, versionId) : null;
  if (version === null) throw GONE();
  try {
    return { version, doc: bodyDoc(version.snapshot) };
  } catch {
    throw new HistoryError(422, "this version can't be read");
  }
}

export async function pageVersion(pool: pg.Pool, userId: string, pageId: string, versionId: string): Promise<VersionBody> {
  const page = await editablePage(pool, userId, pageId);
  const { version, doc } = await bodyOf(pool, pageId, versionId);
  return { ...(await viewsOf(pool, page, userId, [version]))[0]!, doc };
}

/** Renames the page as the person, through the same rules as their own rename. Returns why not, if it wasn't. */
async function rename(pool: pg.Pool, userId: string, pageId: string, guest: boolean, title: string): Promise<string | null> {
  const op = { op: "PATCH", table: guest ? "guest_page" : "page", id: guest ? `${userId}:${pageId}` : pageId, data: { title }, metadata: JSON.stringify({ opId: `restore.${randomUUID()}`, createdAt: Date.now() }) };
  const { results } = await applyUpload(pool, userId, parseUpload({ installId: "history", ops: [op] }));
  const result = results[0]!;
  return result.status === "applied" ? null : (result.reason ?? result.status);
}

/** Puts a version back: the body first, through the page service, then the title it had, if it was kept. */
export async function restoreVersion(
  pool: pg.Pool,
  bodies: Pick<Bodies, "restore">,
  userId: string,
  pageId: string,
  versionId: string,
  allowed: () => boolean = () => true,
): Promise<RestoreOutcome> {
  const page = await editablePage(pool, userId, pageId);
  const { version, doc } = await bodyOf(pool, pageId, versionId);
  // Counted only for a page the person may restore, so made-up ids neither count nor fill the limiter.
  if (!allowed()) throw new HistoryError(429, "too many restores of this page; try again in a minute");
  const restored = await bodies.restore({ pageId, userId, doc, by: (await wasReimported(pool, pageId)) ? "content" : "id" });
  if (restored.outcome === "refused") throw new HistoryError(409, `the version couldn't be restored: ${restored.reason}`);
  if (version.title === null || version.title === page.title) return restored;
  const refused = await rename(pool, userId, pageId, page.guest, version.title);
  if (refused !== null) throw new HistoryError(409, `the page's text was restored, but its title couldn't be: ${refused}`);
  return { outcome: "restored" };
}

export type HistoryRouteOptions = {
  pool: pg.Pool;
  /** null when the server has no page service to restore through: restoring answers 503. */
  bodies: Pick<Bodies, "restore"> | null;
  account: (request: FastifyRequest) => Promise<{ id: string }>;
  /** Restores per person per page a minute; each rewrites the whole page and keeps a version (decision 0114). */
  restoresPerMinute?: number;
};

/** Far above anyone going back and forth by hand. */
export const RESTORES_PER_MINUTE = 10;

const id = { type: "string", minLength: 1, maxLength: 200 };
const params = (...names: string[]) => ({ type: "object", additionalProperties: false, required: names, properties: Object.fromEntries(names.map((n) => [n, id])) });

export function registerHistory(app: FastifyInstance, { pool, bodies, account, restoresPerMinute = RESTORES_PER_MINUTE }: HistoryRouteOptions): void {
  const restores = new LinkLimiter({ max: restoresPerMinute, windowMs: 60_000 });
  app.get<{ Params: { id: string }; Querystring: { after?: string } }>(
    "/api/pages/:id/history",
    { schema: { params: params("id"), querystring: { type: "object", additionalProperties: false, properties: { after: { type: "string", pattern: VERSION_ID.source } } } } },
    async (request) => pageHistory(pool, (await account(request)).id, request.params.id, request.query.after ?? null),
  );
  app.get<{ Params: { id: string; version: string } }>("/api/pages/:id/history/:version", { schema: { params: params("id", "version") } }, async (request) =>
    pageVersion(pool, (await account(request)).id, request.params.id, request.params.version),
  );
  app.post<{ Params: { id: string; version: string } }>(
    "/api/pages/:id/history/:version/restore",
    // A JSON body, if an empty one: a type no cross-site form can send.
    { schema: { params: params("id", "version"), body: { type: "object", additionalProperties: false, properties: {} } } },
    async (request) => {
      const me = await account(request);
      if (bodies === null) throw new HistoryError(503, "restoring isn't set up on this server");
      return restoreVersion(pool, bodies, me.id, request.params.id, request.params.version, () => restores.allow(`${me.id}\0${request.params.id}`));
    },
  );
}
