import { FIRST_KEY, keyAfter, keyBetween } from "@workspace/schema/order";
import type { Page } from "../workspace/api.ts";
import type { GetAll } from "./queries.ts";
import { metadata, randomId, type WriteDb, type WriteOptions, type WriteTx } from "./writes.ts";

/**
 * The reader's favorites on the device (M1b PR 1; docs/design/m1b-workspace.md, "Favorites"): the pages they starred, in
 * their own order, synced to them alone. A star's row is `<user>:<page>`, so starring on two devices makes one.
 */
export type Favorite = Pick<Page, "id" | "title" | "icon" | "kind">;

/**
 * A workspace's favorites, in order. One whose page is in the trash, or under a page that is, or not on this device, isn't
 * listed; it is back when the page is. Trashing on the device marks only the page itself (M2 PR 10b), so each page's
 * parents are looked at too: at most 100 favorites, a few steps each, by id. A guest's pages are their own rows, and rows
 * of their databases are in `page`. UNION, not UNION ALL, so a loop of parents still ends.
 * The page and the guest's row of it are read apart: one LEFT JOIN of both read all of guest_page for each favorite.
 */
export const FAVORITES_SQL = `WITH RECURSIVE up(favorite, parent, trashed) AS (
    SELECT f.id, p.parent_id, p.trashed_at FROM favorite f CROSS JOIN page p ON p.id = f.page_id WHERE f.workspace_id = ?1
    UNION SELECT f.id, g.parent_id, g.trashed_at FROM favorite f CROSS JOIN guest_page g ON g.page_id = f.page_id WHERE f.workspace_id = ?1
    UNION SELECT up.favorite, p.parent_id, p.trashed_at FROM up CROSS JOIN page p ON p.id = up.parent
    UNION SELECT up.favorite, g.parent_id, g.trashed_at FROM up CROSS JOIN guest_page g ON g.page_id = up.parent
  )
  SELECT id, title, icon, kind FROM (
    SELECT f.page_id AS id, p.title AS title, p.icon AS icon, p.kind AS kind, f.sort_key AS sort_key
      FROM favorite f CROSS JOIN page p ON p.id = f.page_id
      WHERE f.workspace_id = ?1 AND f.id NOT IN (SELECT favorite FROM up WHERE trashed IS NOT NULL)
    UNION ALL SELECT f.page_id, g.title, g.icon, g.kind, f.sort_key
      FROM favorite f CROSS JOIN guest_page g ON g.page_id = f.page_id
      WHERE f.workspace_id = ?1 AND f.id NOT IN (SELECT favorite FROM up WHERE trashed IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM page WHERE page.id = f.page_id)
  ) ORDER BY sort_key, id`;

export function readFavorites(getAll: GetAll) {
  return {
    favorites: async (workspaceId: string): Promise<Favorite[]> =>
      (await getAll<{ id: string; title: string | null; icon: string | null; kind: string | null }>(FAVORITES_SQL, [workspaceId])).map((f) => ({
        id: f.id,
        title: f.title ?? "",
        icon: f.icon ?? null,
        ...(f.kind === "database" || f.kind === "row" ? { kind: f.kind } : {}),
      })),
  };
}

export type FavoriteWrites = {
  /** Stars a page, last in the list; one already starred is left where it is. */
  add: (userId: string, workspaceId: string, pageId: string) => Promise<void>;
  remove: (userId: string, pageId: string) => Promise<void>;
  /**
   * Moves a favorite one place up (-1) or down (1), past the one listed there. Worked out from the order in the database
   * rather than the one on the screen, so pressing twice quickly moves it twice.
   */
  move: (userId: string, workspaceId: string, pageId: string, by: -1 | 1) => Promise<void>;
};

type Row = { id: string; pageId: string; key: string };
/** Every star in the workspace, hidden ones too, so a move keeps them in their places. */
const all = (tx: WriteTx, workspaceId: string) => tx.getAll<Row>("SELECT id, page_id AS pageId, sort_key AS key FROM favorite WHERE workspace_id = ? ORDER BY sort_key, page_id", [workspaceId]);

export function favoriteWrites(db: WriteDb, { now = Date.now, newId = randomId }: WriteOptions = {}): FavoriteWrites {
  const stamp = () => metadata(newId("o"), now());
  const setKey = (tx: WriteTx, id: string, key: string) => tx.execute("UPDATE favorite SET sort_key = ?, _metadata = ? WHERE id = ?", [key, stamp(), id]);
  return {
    add: (userId, workspaceId, pageId) =>
      db.writeTransaction(async (tx) => {
        const rows = await all(tx, workspaceId);
        const id = `${userId}:${pageId}`;
        if (rows.some((r) => r.id === id)) return;
        await tx.execute("INSERT INTO favorite (id, workspace_id, page_id, sort_key, _metadata) VALUES (?, ?, ?, ?, ?)", [id, workspaceId, pageId, keyAfter(rows.at(-1)?.key ?? null), stamp()]);
      }),
    remove: (userId, pageId) => db.writeTransaction(async (tx) => void (await tx.execute("UPDATE favorite SET _deleted = TRUE, _metadata = ? WHERE id = ?", [stamp(), `${userId}:${pageId}`]))),
    move: (userId, workspaceId, pageId, by) =>
      db.writeTransaction(async (tx) => {
        const rows = await all(tx, workspaceId);
        const moved = rows.find((r) => r.id === `${userId}:${pageId}`);
        const listed = (await tx.getAll<{ id: string }>(FAVORITES_SQL, [workspaceId])).map((f) => f.id);
        const from = listed.indexOf(pageId);
        const past = from === -1 ? undefined : listed[from + by];
        if (moved === undefined || past === undefined) return;
        const rest = rows.filter((r) => r !== moved);
        const at = rest.findIndex((r) => r.pageId === past) + (by === 1 ? 1 : 0);
        let key: string;
        try {
          key = keyBetween(rest[at - 1]?.key ?? null, rest[at]?.key ?? null);
        } catch {
          // Two starred on different devices can have one key, with no room between: every key is written again.
          let next = FIRST_KEY;
          for (const row of [...rest.slice(0, at), moved, ...rest.slice(at)]) {
            await setKey(tx, row.id, next);
            next = keyAfter(next);
          }
          return;
        }
        await setKey(tx, moved.id, key);
      }),
  };
}
