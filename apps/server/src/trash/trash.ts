import { authorize, may, pageAccess, roleOf, subtree, viewOf, type AccessView, type Page, type World } from "@workspace/access";
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import { namedIn, withoutPages, type Naming } from "../imports/after.ts";
import { applyUpload } from "../upload/apply.ts";
import { hashOp, type Op } from "../upload/parse.ts";
import { loadWorld } from "../upload/store.ts";

/**
 * Deleting pages in the trash for good (docs/design/delete-for-good.md, part 2; decision 0164). A person first looks,
 * and is told what would go and given a mark of it; deleting takes that mark, and is refused if anything was restored,
 * or trashed anew, since. The deletion itself is the upload's own, with its locks, access checks and notices.
 */

/** Why the trash couldn't do it, in the person's words. `changed`: look again; `restored`: it isn't in the trash. */
export type TrashCode = "missing" | "restored" | "forbidden" | "changed" | "guests";
export class TrashError extends Error {
  override name = "TrashError";
  readonly status: number;
  readonly code: TrashCode;
  constructor(status: number, code: TrashCode, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
const MISSING = () => new TrashError(404, "missing", "that page isn't in the workspace any more");

export type Actor = { userId: string; workspaceId: string };
/** What goes: pages, tables and rows by kind. For one page, those inside it; for the whole trash, all of them. */
type Counts = { pages: number; tables: number; rows: number };
export type Effects = Counts & {
  /** Files that belong to what goes, and that pages which stay show too: they stay with those. */
  files: number;
  /** Tables that stay, with a column of links to a table that goes: the first few names, and how many more. */
  breaks: string[];
  moreBreaks: number;
};
export type PageLook = Effects & { mark: string };
export type Line = { id: string; title: string; mark: string };
/** `recent`: how many of the lines went to the trash in the last RECENT_DAYS. */
export type TrashLook = Effects & { lines: Line[]; recent: number };
/** Whose trash: the workspace's pages, or the person's own Private ones. */
export type Section = "workspace" | "private";

export const RECENT_DAYS = 7;
export const MAX_BREAKS = 5;
/** The record of who deleted what is kept this long. */
export const DELETION_DAYS = 90;

/** The pages that would go, and when each went to the trash: the same only while none was restored, added or trashed anew. */
function markOf(view: AccessView, ids: readonly string[]): string {
  const hash = createHash("sha256");
  for (const id of [...ids].sort()) hash.update(`${id}\n${view.page(id)!.trashedAt ?? ""}\n`);
  return hash.digest("base64url");
}

/** Whether the person may delete the page for good now, or why not. A page they can't see is missing. */
function check(view: AccessView, { userId, workspaceId }: Actor, pageId: string): Page {
  const page = view.page(pageId);
  if (page === undefined || page.workspaceId !== workspaceId || pageAccess(view, userId, pageId) === "none") throw MISSING();
  const verdict = authorize(view, userId, { kind: "deletePage", id: pageId });
  if (verdict.ok) return page;
  if (verdict.code === "forbidden") throw new TrashError(403, "forbidden", "only owners and admins delete the workspace's pages for good");
  throw new TrashError(409, "restored", "that page isn't in the trash any more");
}

function count(view: AccessView, ids: Iterable<string>): Counts {
  const counts = { pages: 0, tables: 0, rows: 0 };
  for (const id of ids) counts[({ page: "pages", database: "tables", row: "rows" } as const)[view.page(id)!.kind ?? "page"]]++;
  return counts;
}

/** What a deletion of `gone` does to what stays. */
async function aftermath(db: pg.ClientBase, view: AccessView, { userId, workspaceId }: Actor, gone: ReadonlySet<string>): Promise<Omit<Effects, keyof Counts>> {
  const ids = [...gone];
  const files = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM app.attachment a WHERE a.workspace_id = $1 AND a.page_id = ANY($2)
        AND EXISTS (SELECT 1 FROM app.attachment_shown s WHERE s.attachment_id = a.id AND NOT (s.page_id = ANY($2)))`,
    [workspaceId, ids],
  );
  const tables = ids.filter((id) => view.page(id)!.kind === "database");
  const linking =
    tables.length === 0
      ? []
      : (
          await db.query<{ database_id: string }>(
            `SELECT DISTINCT d.database_id FROM app.database_property d
              WHERE d.workspace_id = $1 AND d.property ->> 'type' = 'relation' AND d.property ->> 'deletedAt' IS NULL AND d.property ->> 'targetDatabaseId' = ANY($2)`,
            [workspaceId, tables],
          )
        ).rows.map((r) => r.database_id);
  const breaks = linking
    .filter((id) => !gone.has(id) && view.page(id)?.trashedAt === null && pageAccess(view, userId, id) !== "none")
    .map((id) => view.page(id)!.title)
    .sort();
  return { files: files.rows[0]!.n, breaks: breaks.slice(0, MAX_BREAKS), moreBreaks: Math.max(0, breaks.length - MAX_BREAKS) };
}

/** Reads the workspace as it is at one moment, without holding anyone up. */
async function reading<T>(pool: pg.Pool, workspaceId: string, work: (db: pg.ClientBase, view: AccessView, world: World) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const world = await loadWorld(client, [workspaceId]);
    const answer = await work(client, viewOf(world), world);
    await client.query("COMMIT");
    return answer;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** What deleting the page would take with it now. */
export const lookAtPage = (pool: pg.Pool, actor: Actor, pageId: string): Promise<PageLook> =>
  reading(pool, actor.workspaceId, async (db, view) => {
    check(view, actor, pageId);
    const ids = subtree(view, pageId);
    return { mark: markOf(view, ids), ...count(view, ids.filter((id) => id !== pageId)), ...(await aftermath(db, view, actor, new Set(ids))) };
  });

/** What emptying the trash would take: each line of it, latest first, with a mark of its own to delete it by. */
export const lookAtTrash = (pool: pg.Pool, actor: Actor, section: Section, now = Date.now()): Promise<TrashLook> =>
  reading(pool, actor.workspaceId, async (db, view, world) => {
    // Anyone may ask about their own Private pages; about the workspace's, only who may delete them, even with none there.
    if (section === "workspace" && !may(roleOf(view, actor.workspaceId, actor.userId), "deleteFromTrash")) throw new TrashError(403, "forbidden", "only owners and admins empty the workspace's trash");
    const tops: Page[] = [];
    for (const page of world.pages.values()) {
      if (page.trashedAt === null || page.scope !== section || (section === "private" && page.ownerId !== actor.userId)) continue;
      // Inside another page in the trash, it goes with that one.
      if (page.parentId !== null && view.page(page.parentId)?.trashedAt != null) continue;
      tops.push(page);
    }
    tops.sort((a, b) => (a.trashedAt === b.trashedAt ? (a.id < b.id ? -1 : 1) : a.trashedAt! > b.trashedAt! ? -1 : 1));
    const gone = new Set<string>();
    const lines = tops.map((page) => {
      const ids = subtree(view, page.id);
      for (const id of ids) gone.add(id);
      return { id: page.id, title: page.title, mark: markOf(view, ids) };
    });
    const since = now - RECENT_DAYS * 86_400_000;
    return { lines, recent: tops.filter((p) => Date.parse(p.trashedAt!) >= since).length, ...count(view, gone), ...(await aftermath(db, view, actor, gone)) };
  });

/**
 * Deletes the page and everything in it for good, if it's still what was looked at. Answers how many pages went, itself
 * included: none when it had gone already, as after an answer that was lost. One the person can no longer open answers
 * the same, which would otherwise say that it's there: the app says it's one or the other.
 */
export async function deleteForGood(pool: pg.Pool, actor: Actor, pageId: string, mark: string, now = Date.now()): Promise<{ deleted: number }> {
  const op = { op: "DELETE" as const, table: "page" as const, id: pageId, data: {} };
  let ids: string[] = [];
  try {
    await applyUpload(
      pool,
      actor.userId,
      // Its own name each time: asked again, it's decided again, and never answered from the ledger.
      { installId: `trash.${randomUUID()}`, ops: [{ ...op, opId: "delete", createdAt: now, hash: hashOp(op) } satisfies Op] },
      {
        now,
        forGood: true,
        first: (view) => {
          check(view, actor, pageId);
          ids = subtree(view, pageId);
          if (markOf(view, ids) !== mark) throw new TrashError(409, "changed", "something in that page changed since you looked");
        },
        within: async (db, [result]) => {
          if (result!.status === "rejected:too_large") {
            throw new TrashError(409, "guests", "this is shared with too many guests to delete at once. Restore it, stop sharing it, then move it to the trash and delete it");
          }
          // `first` has asked everything else that could refuse it.
          if (result!.status !== "applied") throw new Error(`deleting a page for good was ${result!.status}: ${result!.reason ?? ""}`);
          await db.query("INSERT INTO app.page_deletion (workspace_id, user_id, page_id, pages, at) VALUES ($1, $2, $3, $4, $5)", [actor.workspaceId, actor.userId, pageId, ids.length, new Date(now)]);
          // An import's result names the pages it made at its top, for 30 days after it.
          const gone = new Set(ids);
          for (const { id, result } of (await db.query<{ id: string; result: Naming }>("SELECT id, result FROM app.import_job WHERE workspace_id = $1 AND result IS NOT NULL ORDER BY id FOR UPDATE", [actor.workspaceId])).rows) {
            if (namedIn(result).some((page) => gone.has(page))) await db.query("UPDATE app.import_job SET result = $2 WHERE id = $1", [id, withoutPages(result, gone)]);
          }
        },
      },
    );
  } catch (error) {
    if (error instanceof TrashError && error.code === "missing") return { deleted: 0 };
    throw error;
  }
  return { deleted: ids.length };
}

/** Forgets deletions older than DELETION_DAYS. */
export async function pruneDeletions(pool: pg.Pool): Promise<number> {
  return (await pool.query("DELETE FROM app.page_deletion WHERE at < now() - make_interval(days => $1)", [DELETION_DAYS])).rowCount ?? 0;
}
