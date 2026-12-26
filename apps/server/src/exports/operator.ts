import { mkdtemp, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import type pg from "pg";
import type { DiskFiles } from "../attachments/files.ts";
import { ExportFiles, type FreeBytes } from "./files.ts";
import { inlineBuild } from "./host.ts";
import { ExportProblem, newExportId, scopeFor } from "./jobs.ts";
import { takeSnapshot } from "./snapshot.ts";
import { lookBeforeExport } from "../attachments/shown.ts";
import type { Role } from "@workspace/access";

/**
 * `admin export --as <person> --by <operator> <workspace-id> <path>` (docs/design/workspace-export.md; decision 0120): the export that
 * person would get, under the same rules, written to a file only the operator's own user can read. That it was made,
 * for whom and by whom is recorded before anything is read, and that record is kept.
 */
export type OperatorDeps = { readonly files: DiskFiles; readonly scanned: boolean; readonly operator: string; readonly free?: FreeBytes; readonly signal?: AbortSignal };

export async function exportAs(pool: pg.Pool, [person, workspaceId, path]: readonly [string, string, string], print: (line: string) => void, deps: OperatorDeps): Promise<number> {
  const { rows } = await pool.query<{ id: string; role: Role }>(
    `SELECT u.id, m.role FROM auth."user" u JOIN app.workspace_member m ON m.user_id = u.id JOIN app.workspace w ON w.id = m.workspace_id
     WHERE (u.id = $1 OR u.email = lower(trim($1))) AND m.workspace_id = $2 AND m.removed_at IS NULL AND w.deleted_at IS NULL`,
    [person, workspaceId],
  );
  const who = rows[0];
  if (who === undefined) {
    print(`${person} isn't in ${workspaceId}`);
    return 1;
  }
  const scope = scopeFor(who.role);
  if (scope === null) {
    print(`${person} is a guest in ${workspaceId}, and guests can't export`);
    return 1;
  }
  const out = resolve(path);
  // The attachments' folder is backed up, and backups can't be edited: an export there would be kept for weeks.
  if (!relative(resolve(deps.files.root), out).startsWith("..")) {
    print(`${out} is in the attachments' folder, which is backed up; write it somewhere else, such as /tmp`);
    return 1;
  }
  if (await stat(out).then(() => true, () => false)) {
    print(`${out} is already there`);
    return 1;
  }
  await pool.query("INSERT INTO app.export_job (id, workspace_id, created_by, scope, state, finished_at, operator) VALUES ($1, $2, $3, $4, 'deleted', now(), $5)", [newExportId(), workspaceId, who.id, scope, deps.operator]);
  // Made beside where it goes, so moving it there can't leave half a file under its name.
  const signal = deps.signal ?? new AbortController().signal;
  const work = await mkdtemp(join(dirname(out), `.${basename(out)}-`));
  try {
    const room = new ExportFiles(work, deps.free);
    await lookBeforeExport(pool, workspaceId, signal);
    await takeSnapshot(pool, { workspaceId, userId: who.id, scope }, work, { scanned: deps.scanned, has: (w, hash) => deps.files.has(w, hash), room: (bytes) => room.room(bytes), signal });
    signal.throwIfAborted();
    const zip = join(work, "export.zip");
    const { bytes } = await inlineBuild({ dir: work, out: zip, files: deps.files.root }, { report: () => {}, signal });
    signal.throwIfAborted();
    await rename(zip, out);
    print(`exported ${workspaceId} as ${who.id} sees it (${scope === "workspace" ? "the workspace and their Private pages" : "their Private pages only"}): ${bytes} bytes in ${out}`);
    print("It holds that person's Private pages: give it to nobody else. Recorded as made by " + deps.operator + ".");
    return 0;
  } catch (error) {
    if (signal.aborted) {
      print("stopped; nothing was written");
      return 1;
    }
    if (!(error instanceof ExportProblem)) throw error;
    print(error.message);
    return 1;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
