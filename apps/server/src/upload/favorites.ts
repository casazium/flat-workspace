import { pageAccess, type AccessView } from "@workspace/access";
import { isKey } from "@workspace/schema/order";
import type pg from "pg";
import { Refusal } from "./changes.ts";
import type { Op } from "./parse.ts";

/**
 * A person's favorites (docs/design/m1b-workspace.md, "Favorites"; M1b PR 1, decision 0072): a star puts a page in
 * their own list, a move changes its sort key, and taking the star off deletes the row. Only a page they can read can be
 * starred; the upload holds that page's workspace's access lock, so a star can't cross a revocation, and migration
 * 0026's triggers take it away with the page.
 */

/** At most this many in a workspace for one person: a list for the pages they live in, and small to sync. */
export const MAX_FAVORITES = 100;

const invalid = (message: string) => new Refusal("invalid", message);

/** The page a star's row is for, from its id `<user>:<page>`; undefined for an id that isn't this person's. */
const pageOf = (actor: string, id: string): string | undefined => (id.startsWith(`${actor}:`) && id.length > actor.length + 1 ? id.slice(actor.length + 1) : undefined);

/**
 * The page a star's upload names, so it takes the workspace's access lock. A new star needs its page read. A move doesn't,
 * but an upload can move all hundred, and without the lock two of them, or one and a removal, can each hold rows the
 * other waits for. Taking a star off needs nothing.
 */
export const starredPage = (actor: string, op: Op): string[] => (op.table === "favorite" && op.op !== "DELETE" ? [pageOf(actor, op.id) ?? []].flat() : []);

const sortKey = (value: unknown): string => {
  if (typeof value !== "string" || !isKey(value)) throw invalid("a favorite needs a sort key");
  return value;
};

export async function applyFavoriteOp({ db, actor, view }: { db: pg.ClientBase; actor: string; view: AccessView }, op: Op): Promise<void> {
  const pageId = pageOf(actor, op.id);
  if (pageId === undefined) throw new Refusal("forbidden", "a person's favorites are their own");
  if (op.op === "DELETE") {
    // Always allowed, and no error for one already gone: it may have gone with its page while they were offline.
    await db.query("DELETE FROM app.favorite WHERE id = $1 AND user_id = $2", [op.id, actor]);
    return;
  }
  const { sort_key, ...rest } = op.data;
  const ids: Record<string, string | undefined> = { user_id: actor, page_id: pageId, workspace_id: view.page(pageId)?.workspaceId };
  for (const column of Object.keys(rest)) if (!(column in ids)) throw invalid(`column ${column} can't be written`);
  if (op.op === "PATCH") {
    if (Object.keys(rest).length > 0) throw invalid("a favorite can only be moved or removed");
    if (sort_key === undefined) return;
    await db.query("UPDATE app.favorite SET sort_key = $3 WHERE id = $1 AND user_id = $2", [op.id, actor, sortKey(sort_key)]);
    return;
  }
  const page = view.page(pageId);
  if (page === undefined || pageAccess(view, actor, pageId) === "none") throw new Refusal("not_found", `page ${pageId} not found`);
  for (const [column, value] of Object.entries(rest)) if (value !== ids[column]) throw invalid(`${column} doesn't match the favorite's page`);
  const key = sortKey(sort_key);
  const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.favorite WHERE user_id = $1 AND workspace_id = $2 AND id <> $3", [actor, page.workspaceId, op.id]);
  if (rows[0]!.n >= MAX_FAVORITES) throw new Refusal("too_large", `a workspace has at most ${MAX_FAVORITES} favorites`);
  // Starred on another device first: one star, where this device last put it.
  await db.query(
    "INSERT INTO app.favorite (id, user_id, workspace_id, page_id, sort_key) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO UPDATE SET sort_key = EXCLUDED.sort_key",
    [op.id, actor, page.workspaceId, pageId, key],
  );
}
