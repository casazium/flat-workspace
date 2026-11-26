import type pg from "pg";
import type { Access, Identity } from "./server.ts";

/**
 * M1's access rule (docs/design/m1-editor.md, PR 4): a member of a workspace may edit any page in it that isn't in the
 * trash. M2 replaces this with roles, page sharing and guests; the server still decides, never the client.
 */
export function workspaceAccess(pool: pg.Pool): (identity: Identity, pageId: string) => Promise<Access> {
  return async ({ workspaceId }, pageId) => {
    const res = await pool.query<{ workspace_id: string; trashed: boolean }>("SELECT workspace_id, trashed_at IS NOT NULL AS trashed FROM app.page WHERE id = $1", [pageId]);
    const page = res.rows[0];
    return page !== undefined && page.workspace_id === workspaceId && !page.trashed ? "edit" : "none";
  };
}
