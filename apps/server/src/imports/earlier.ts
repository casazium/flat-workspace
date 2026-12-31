import { decodeDoc, yDocToDoc } from "@workspace/editor";
import type { JsonValue } from "@workspace/import";
import type { Property } from "@workspace/schema";
import type pg from "pg";
import { bodyHashOf, type Earlier, type EarlierItem, type EarlierRow, type WrittenColumns } from "./plan.ts";

/**
 * What earlier imports of an export wrote, and how it stands now (M4 PR 4; docs/design/m4-import.md, "Re-imports";
 * decision 0063): read for the preview, and once more when the job starts, kept beside the upload so the job plans
 * the same way however often it resumes.
 */

/**
 * Earlier imports' records the importer may see: their pages in the workspace section, or in the importer's own Private
 * section. Only members import, and a member reads every workspace page, trashed ones aside (which a re-import still has
 * to know about). Someone else's Private import with the same key is left out, as if it weren't there: its paths, row
 * titles and columns never reach this importer's preview, and the writer leaves its records alone (`HIDDEN_ITEMS_SQL`).
 * `p` is the record's page, `$3` the importer (null for an account that's gone: workspace pages only).
 */
export const VISIBLE_TO_IMPORTER = "(p.scope = 'workspace' OR p.owner_id = $3)";

/** The paths among `$3` whose earlier records, under workspace `$1` and key `$2`, point at a page importer `$4` can't see. */
export const HIDDEN_ITEMS_SQL = `SELECT i.path FROM app.import_item i JOIN app.page p ON p.id = i.page_id
  WHERE i.workspace_id = $1 AND i.source_key = $2 AND i.path = ANY($3) AND NOT (p.scope = 'workspace' OR p.owner_id IS NOT DISTINCT FROM $4)`;

/**
 * The key an import's records are kept under (decision 0110). An import into the workspace section shares its records
 * with every member who imports the same export there. An import into someone's Private section keeps them under a key
 * of its own, so another member's import of an export with the same name neither sees them nor takes their place, and
 * each keeps its own records for its next re-import. Source keys can't hold control characters (createJob), so the
 * separator can't be typed into one.
 */
export function recordKey(sourceKey: string, scope: "workspace" | "private", owner: string | null): string {
  return scope === "private" ? `${sourceKey}\u001fprivate\u001f${owner ?? ""}` : sourceKey;
}

/** The section a job's pages go to, for its records' key: its destination's, as the destination stands now. */
export async function recordScope(db: pg.Pool | pg.ClientBase, job: { destination: "page" | "top" | "private"; parentId: string | null }): Promise<"workspace" | "private"> {
  if (job.destination !== "page") return job.destination === "private" ? "private" : "workspace";
  const found = await db.query<{ scope: "workspace" | "private" }>("SELECT scope FROM app.page WHERE id = $1", [job.parentId]);
  return found.rows[0]?.scope ?? "workspace";
}

/**
 * Everything a re-import of `sourceKey` in the workspace plans against; nothing for an export imported first now. What
 * was taken back is made anew, unless it was restored from the trash (decision 0154).
 */
export async function loadEarlier(db: pg.Pool | pg.ClientBase, workspaceId: string, sourceKey: string, importer: string | null): Promise<Earlier> {
  const found = await db.query<{
    path: string;
    kind: "page" | "database";
    page_id: string;
    source_hash: string | null;
    output_hash: string;
    body_hash: string | null;
    columns: WrittenColumns | null;
    parent_id: string | null;
    title: string;
    written_title: string | null;
    trashed: boolean;
  }>(
    `SELECT i.path, i.kind, i.page_id, i.source_hash, i.output_hash, i.body_hash, i.columns, i.title AS written_title, p.parent_id, p.title, p.trashed_at IS NOT NULL AS trashed
     FROM app.import_item i JOIN app.page p ON p.id = i.page_id WHERE i.workspace_id = $1 AND i.source_key = $2 AND ${VISIBLE_TO_IMPORTER}
       AND (i.taken_back_at = p.trashed_at) IS NOT TRUE`,
    [workspaceId, sourceKey, importer],
  );
  const items: Record<string, EarlierItem> = {};
  for (const r of found.rows) {
    items[r.path] = { kind: r.kind, pageId: r.page_id, parentId: r.parent_id, title: r.title, writtenTitle: r.written_title, trashed: r.trashed, sourceHash: r.source_hash, outputHash: r.output_hash, bodyHash: r.body_hash, columns: r.columns };
  }
  if (found.rows.length === 0) return { items, rows: {}, lastKeys: {}, lastPositions: {}, properties: {} };
  const rows: Record<string, EarlierRow[]> = {};
  const written = await db.query<{ path: string; page_id: string; position: number; title: string; cells: Record<string, JsonValue> }>(
    "SELECT path, page_id, position, title, cells FROM app.import_row WHERE workspace_id = $1 AND source_key = $2 ORDER BY path, position",
    [workspaceId, sourceKey],
  );
  for (const r of written.rows) if (items[r.path] !== undefined) (rows[r.path] ??= []).push({ pageId: r.page_id, position: r.position, title: r.title, cells: r.cells });
  const pageIds = found.rows.map((r) => r.page_id);
  const parents = [...new Set([...pageIds, ...found.rows.flatMap((r) => (r.parent_id === null ? [] : [r.parent_id]))])];
  const keys = await db.query<{ parent_id: string; key: string }>(`SELECT parent_id, max(sort_key COLLATE "C") AS key FROM app.page WHERE parent_id = ANY($1) GROUP BY parent_id`, [parents]);
  const lastKeys = Object.fromEntries(keys.rows.map((r) => [r.parent_id, r.key]));
  const databases = found.rows.filter((r) => r.kind === "database").map((r) => r.page_id);
  const props = await db.query<{ database_id: string; position: string; property: Property }>("SELECT database_id, position, property FROM app.database_property WHERE database_id = ANY($1)", [databases]);
  const lastPositions: Record<string, string> = {};
  const properties: Record<string, Property> = {};
  for (const r of props.rows) {
    properties[r.property.id] = r.property;
    const last = lastPositions[r.database_id];
    if (last === undefined || r.position > last) lastPositions[r.database_id] = r.position;
  }
  return { items, rows, lastKeys, lastPositions, properties };
}

/** How an earlier import read a table, by its columns' names, or whether it made a folder a database or pages. */
export type Kept = Pick<EarlierItem, "kind" | "columns">;

/**
 * How each of `paths` was read the last time the export was imported, for the team or into the importer's own Private
 * section, whichever was later (decision 0199). Unlike `loadEarlier`, what was taken back counts: trying an export
 * privately, taking it back and importing it for the team keeps what was chosen for its tables. What was deleted for
 * good is forgotten with its page. A record's `created_at` is when it was last written, as jobs are kept only 30 days.
 */
export async function loadKept(db: pg.Pool | pg.ClientBase, workspaceId: string, sourceKey: string, importer: string | null, paths: readonly string[]): Promise<Record<string, Kept>> {
  if (paths.length === 0) return {};
  const found = await db.query<Kept & { path: string }>(
    `SELECT DISTINCT ON (i.path) i.path, i.kind, i.columns
     FROM app.import_item i JOIN app.page p ON p.id = i.page_id
     WHERE i.workspace_id = $1 AND i.source_key = ANY($2) AND ${VISIBLE_TO_IMPORTER} AND i.path = ANY($4)
     ORDER BY i.path, i.created_at DESC, i.source_key DESC`,
    [workspaceId, [recordKey(sourceKey, "workspace", null), recordKey(sourceKey, "private", importer)], importer, paths],
  );
  return Object.fromEntries(found.rows.map((r) => [r.path, { kind: r.kind, columns: r.columns }]));
}

/**
 * A page's stored body with the updates saved since, oldest first; null for a page with no body. Read in one statement:
 * the page service folds the updates into the body and deletes them in one transaction, and between two statements that
 * would show the old body with none of them.
 */
export async function storedBody(db: pg.Pool | pg.ClientBase, pageId: string): Promise<Uint8Array[] | null> {
  const { rows } = await db.query<{ snapshot: Buffer; updates: Buffer[] }>(
    "SELECT b.snapshot, ARRAY(SELECT u.update FROM page_bodies.page_update u WHERE u.page_id = b.page_id ORDER BY u.seq) AS updates FROM page_bodies.page_body b WHERE b.page_id = $1",
    [pageId],
  );
  return rows[0] === undefined ? null : [rows[0].snapshot, ...rows[0].updates].map((b) => new Uint8Array(b));
}

/** The hash of a page's body now, as `bodyHashOf` hashes a body written; null for a page with no body or one unreadable. */
export async function bodyHashNow(db: pg.Pool | pg.ClientBase, pageId: string): Promise<string | null> {
  const stored = await storedBody(db, pageId);
  if (stored === null) return null;
  try {
    const ydoc = decodeDoc(stored[0]!, ...stored.slice(1));
    try {
      return bodyHashOf(yDocToDoc(ydoc).toJSON());
    } finally {
      ydoc.destroy();
    }
  } catch {
    return null;
  }
}
