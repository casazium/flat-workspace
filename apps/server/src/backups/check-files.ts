import type pg from "pg";
import type { DiskFiles } from "../attachments/files.ts";

/**
 * The check after a restore (M7 PR 5; deploy/restore.md): the database and the attachments' files come back from two
 * backups, taken at nearly the same moment. This lists what doesn't agree: attachments whose file is missing (shown as
 * broken in pages), and files no attachment names (the sweep deletes them a week after it first finds them unused).
 */

export type MissingFile = { workspaceId: string; hash: string; attachments: number };
export type StrayFile = { workspaceId: string | null; folder: string; hash: string };
export type FileCheck = { attachments: number; files: number; missing: MissingFile[]; unused: StrayFile[] };

export async function checkFiles(pool: pg.Pool, files: DiskFiles): Promise<FileCheck> {
  const { rows } = await pool.query<{ workspace_id: string; content_hash: string; n: number }>(
    "SELECT workspace_id, content_hash, count(*)::int AS n FROM app.attachment GROUP BY workspace_id, content_hash ORDER BY workspace_id, content_hash",
  );
  const named = new Set(rows.map((r) => `${r.workspace_id}\n${r.content_hash}`));
  const missing: MissingFile[] = [];
  for (const r of rows) {
    if (!(await files.has(r.workspace_id, r.content_hash))) missing.push({ workspaceId: r.workspace_id, hash: r.content_hash, attachments: r.n });
  }
  const unused: StrayFile[] = [];
  let count = 0;
  for await (const f of files.list()) {
    count++;
    if (f.workspaceId === null || !named.has(`${f.workspaceId}\n${f.hash}`)) unused.push(f);
  }
  return { attachments: rows.reduce((n, r) => n + r.n, 0), files: count, missing, unused };
}
