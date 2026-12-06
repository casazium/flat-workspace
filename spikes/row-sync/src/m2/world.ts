import type pg from "pg";
import { WORLD } from "../seed.ts";
import { setRole, setShare, type Refresh, type Role } from "./guest.ts";

export type { Role };

/**
 * Test and benchmark data for M2's page model, written in-house. Builds on spike B's world (ws-a with
 * alice as owner and bob as member; ws-b with carol), seeded by db.ts.
 */

export async function resetPages(db: pg.ClientBase): Promise<void> {
  await db.query("TRUNCATE write_ledger, guest_page, page_share, page");
  // Back to spike B's world: only its workspaces and members, with their roles.
  await db.query("DELETE FROM workspace WHERE id NOT IN ('ws-a', 'ws-b')");
  await db.query("DELETE FROM member");
  for (const m of WORLD.members) await addMember(db, m.workspace_id, m.user_id, m.role);
}

export async function addMember(db: pg.ClientBase, workspaceId: string, userId: string, role: Role): Promise<void> {
  await db.query(
    "INSERT INTO member (workspace_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role",
    [workspaceId, userId, role],
  );
}

export type TreeOptions = { workspaceId: string; prefix: string; count: number; parentId?: string | null; fanout?: number; scope?: "workspace" | "private"; ownerId?: string };

/**
 * Insert `count` pages as a tree under `parentId`: page 0 is the root, and page i's parent is page
 * floor((i - 1) / fanout). Returns the root's id. Ids are `${prefix}-${i}`.
 */
export async function insertTree(db: pg.ClientBase, { workspaceId, prefix, count, parentId = null, fanout = 10, scope = "workspace", ownerId }: TreeOptions): Promise<string> {
  if (!Number.isInteger(count) || count < 1) throw new RangeError("count must be a positive integer");
  if (!Number.isInteger(fanout) || fanout < 1) throw new RangeError("fanout must be a positive integer");
  if ((scope === "private") !== (ownerId !== undefined)) throw new RangeError("private pages need an owner, and only they");
  const ids = Array.from({ length: count }, (_, i) => `${prefix}-${i}`);
  const parents = ids.map((_, i) => (i === 0 ? parentId : ids[Math.floor((i - 1) / fanout)]!));
  await db.query(
    `INSERT INTO page (id, workspace_id, scope, scope_id, owner_id, parent_id, title, sort_key)
     SELECT u.id, $3, $4, $5, $6, u.parent_id, 'Page ' || u.id, lpad(u.n::text, 8, '0')
       FROM unnest($1::text[], $2::text[]) WITH ORDINALITY AS u (id, parent_id, n)`,
    [ids, parents, workspaceId, scope, ownerId ?? workspaceId, ownerId ?? null],
  );
  return ids[0]!;
}

/** Run `fn` in a transaction holding the workspace's access lock, as the write endpoint does. */
export async function underLock<T>(pool: pg.Pool, workspaceId: string, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [workspaceId]);
    const result = await fn(tx);
    await tx.query("COMMIT");
    return result;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
  }
}

export const changeRole = (pool: pg.Pool, workspaceId: string, userId: string, role: Role | null): Promise<Refresh> =>
  underLock(pool, workspaceId, (tx) => setRole(tx, workspaceId, userId, role));

export const share = (pool: pg.Pool, workspaceId: string, pageId: string, userId: string, level: "view" | "edit" | null): Promise<Refresh> =>
  underLock(pool, workspaceId, (tx) => setShare(tx, workspaceId, pageId, userId, level));
