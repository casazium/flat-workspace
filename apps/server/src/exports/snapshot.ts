import { READABLE_PAGES_SQL } from "@workspace/db/access";
import type { Role } from "@workspace/access";
import type { ExportAttachment, ExportPage } from "@workspace/export/workspace";
import { filePath } from "@workspace/export/workspace";
import type { Property, View } from "@workspace/schema";
import pg from "pg";
import { mirrorId } from "../upload/databases.ts";
import { ExportProblem, scopeFor, type ExportScope } from "./jobs.ts";
import { SpoolWriter, type Ref, type SnapshotIndex, type SpooledThread } from "./spool.ts";

/**
 * Reads what an export holds, as the person exporting sees it, in one repeatable-read, read-only transaction, and
 * spools it to disk (docs/design/workspace-export.md, "What goes in"; decision 0120).
 *
 * Which pages: those `bodyAccess` would open for them (READABLE_PAGES_SQL, held equal to it by a test), less, for a
 * member, everything but their own Private pages. Everything else hangs off those pages: databases, rows, comments and
 * files are read only by the ids of pages in that list, so a page the person can't open brings nothing with it.
 *
 * Which tables: SNAPSHOT_TABLES, and nothing outside it. A test runs this file as a database role that can read only
 * those columns, and another fails when a migration adds a table or column that isn't sorted into one list or the other.
 */

/** Every column the snapshot reads, by table. */
export const SNAPSHOT_TABLES = {
  "app.workspace": ["id", "name", "deleted_at"],
  "app.workspace_member": ["workspace_id", "user_id", "role", "name", "removed_at"],
  "app.legacy_member": ["id", "workspace_id", "name", "account_id"],
  // Read only to decide access, by READABLE_PAGES_SQL.
  "app.guest_page": ["workspace_id", "user_id", "page_id"],
  "app.page": ["id", "workspace_id", "parent_id", "title", "icon", "sort_key", "trashed_at", "created_at", "updated_at", "scope", "owner_id", "kind"],
  "app.database_property": ["id", "database_id", "position", "property"],
  "app.formula_definition": ["id", "database_id", "language_version", "source", "disabled"],
  "app.database_view": ["id", "database_id", "position", "view"],
  "app.row_values": ["id", "database_id", "cells", "unconverted"],
  "app.relation_edge": ["id", "database_id", "property_id", "from_row", "to_row"],
  "app.comment_thread": ["id", "page_id", "block_id", "anchor_start", "anchor_end", "quote", "resolved_at", "created_at"],
  "app.comment": ["id", "thread_id", "author_id", "body", "edited_at", "created_at"],
  "app.attachment": ["id", "workspace_id", "page_id", "content_hash", "size", "media_type", "name"],
  // Read only to find files whose own page is in the trash or gone.
  "app.attachment_shown": ["attachment_id", "page_id"],
  "app.file_scan": ["workspace_id", "content_hash", "verdict"],
  "page_bodies.page_body": ["page_id", "snapshot"],
  "page_bodies.page_update": ["seq", "page_id", "update"],
} as const satisfies Record<string, readonly string[]>;

/** What an export never holds, as workspace.yaml says it. */
export const LEFT_OUT: Readonly<Record<ExportScope, readonly string[]>> = {
  workspace: [
    "other people's Private pages",
    "the trash",
    "page history",
    "sharing: who pages are shared with, guests, invites and read-only links",
    "settings, accounts, sign-ins, keys and tokens",
    "favorites and notifications",
  ],
  private: [
    "the workspace's shared pages: a member's export holds only their own Private pages",
    "the trash",
    "page history",
    "settings, accounts, sign-ins, keys and tokens",
    "favorites and notifications",
  ],
};

/** What the app calls a comment's author it can't name (CommentsPanel). */
export const DELETED_ACCOUNT = "A deleted account";
export const FORMER_MEMBER = "A former member";

export type SnapshotOptions = {
  /** Whether files must have been checked for malware to be included: true while the server scans files. */
  readonly scanned: boolean;
  /** Whether a file's bytes are here. */
  readonly has: (workspaceId: string, hash: string) => Promise<boolean>;
  /** Refuses, by throwing, an export the disk has no room for: about how many bytes it is. */
  readonly room: (bytes: number) => Promise<void>;
  /** Stops the snapshot, a query under way included. */
  readonly signal?: AbortSignal;
};

/** Bodies read from the database at once, in bytes; one bigger than this is read on its own. */
const BODIES_AT_ONCE = 8 * 1024 * 1024;
/** Databases', and pages' comments, are read for this many pages at once. */
const PAGES_AT_ONCE = 500;

/** The longest one query may take, so a snapshot can't hold its transaction open for ever. */
const QUERY_TIMEOUT_MS = 5 * 60_000;
/** About what an edge, and a row or comment beside its cells or text, take as JSON. */
const RECORD_BYTES = 200;

const iso = (at: Date): string => at.toISOString();
function* chunks<T>(list: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < list.length; i += size) yield list.slice(i, i + size);
}

export type Asked = { readonly workspaceId: string; readonly userId: string; readonly scope: ExportScope };

/** Takes the snapshot into `dir`, which exists and is empty. */
export async function takeSnapshot(pool: pg.Pool, asked: Asked, dir: string, options: SnapshotOptions): Promise<SnapshotIndex> {
  const { signal } = options;
  signal?.throwIfAborted();
  const client = await pool.connect();
  const { rows } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid").catch((error: unknown) => {
    client.release(true);
    throw error;
  });
  // Waited for before the connection goes back, so it can't stop someone else's query on it.
  let cancelling: Promise<void> = Promise.resolve();
  const cancel = () => {
    cancelling = cancelQuery(pool, rows[0]!.pid);
  };
  signal?.addEventListener("abort", cancel);
  let spool: SpoolWriter | null = null;
  try {
    spool = await SpoolWriter.create(dir);
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${QUERY_TIMEOUT_MS}`);
    const index = await read(client, asked, spool, options);
    await client.query("COMMIT");
    await spool.close(index);
    return index;
  } catch (error) {
    signal?.removeEventListener("abort", cancel);
    await cancelling;
    await client.query("ROLLBACK").catch(() => {});
    await spool?.abandon();
    throw signal?.aborted === true ? signal.reason : error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    await cancelling;
    client.release();
  }
}

/** Stops the query a connection is running, from one of its own: the pool may have none to spare. */
async function cancelQuery(pool: pg.Pool, pid: number): Promise<void> {
  const other = new pg.Client(pool.options);
  try {
    await other.connect();
    await other.query("SELECT pg_cancel_backend($1)", [pid]);
  } catch {
    // The query ends by itself, or at its timeout.
  } finally {
    await other.end().catch(() => {});
  }
}

async function read(client: pg.PoolClient, { workspaceId, userId, scope }: Asked, spool: SpoolWriter, { scanned, has, room, signal }: SnapshotOptions): Promise<SnapshotIndex> {
  const q = async <T extends pg.QueryResultRow>(sql: string, params: readonly unknown[]): Promise<T[]> => {
    signal?.throwIfAborted();
    return (await client.query<T>(sql, [...params])).rows;
  };

  // Who asks, in this same snapshot: a role taken away before it brings nothing.
  const [me] = await q<{ role: Role; name: string | null; workspace: string; at: Date }>(
    `SELECT m.role, m.name, w.name AS workspace, now() AS at FROM app.workspace_member m JOIN app.workspace w ON w.id = m.workspace_id
     WHERE m.workspace_id = $1 AND m.user_id = $2 AND m.removed_at IS NULL AND w.deleted_at IS NULL`,
    [workspaceId, userId],
  );
  const may = me === undefined ? null : scopeFor(me.role);
  if (me === undefined || may === null || (scope === "workspace" && may !== "workspace")) throw new ExportProblem("Your role in this workspace no longer lets you make this export.");

  const pageRows = await q<{ id: string; parent_id: string | null; kind: ExportPage["kind"]; title: string; icon: string | null; sort_key: string; scope: string; created_at: Date; updated_at: Date }>(
    // The pages are read by their ids alone, which are of this workspace: with more to go by, Postgres may compare every
    // page with every readable one right after an import (decision 0168).
    `WITH readable AS MATERIALIZED (SELECT p.id, p.parent_id, p.kind, p.title, p.icon, p.sort_key, p.scope, p.owner_id, p.created_at, p.updated_at FROM (${READABLE_PAGES_SQL}) r JOIN app.page p ON p.id = r.id)
     SELECT p.id, p.parent_id, p.kind, p.title, p.icon, p.sort_key, p.scope, p.created_at, p.updated_at FROM readable p
     WHERE ($3 OR (p.scope = 'private' AND p.owner_id = $2)) ORDER BY p.id`,
    [workspaceId, userId, scope === "workspace"],
  );
  const pages: ExportPage[] = pageRows.map((p) => ({ id: p.id, parentId: p.parent_id, kind: p.kind, title: p.title, icon: p.icon, sortKey: p.sort_key, private: p.scope === "private", createdAt: iso(p.created_at), updatedAt: iso(p.updated_at) }));
  const pageIds = pages.map((p) => p.id);

  // Names as the person's own device has them (PEOPLE_SQL in apps/web): current members', and M1 members' as M1 had them.
  const people = await q<{ id: string; name: string }>(
    `SELECT m.user_id AS id, m.name FROM app.workspace_member m WHERE m.workspace_id = $1 AND m.removed_at IS NULL AND m.name IS NOT NULL
     UNION ALL
     SELECT l.id, coalesce(nullif(trim(a.name), ''), l.name) FROM app.legacy_member l
       LEFT JOIN app.workspace_member a ON a.workspace_id = l.workspace_id AND a.user_id = l.account_id AND a.removed_at IS NULL
      WHERE l.workspace_id = $1 AND NOT EXISTS (SELECT 1 FROM app.workspace_member s WHERE s.workspace_id = l.workspace_id AND s.user_id = l.id AND s.removed_at IS NULL AND s.name IS NOT NULL)
     ORDER BY 1`,
    [workspaceId],
  );
  const nameOf = new Map(people.map((p) => [p.id, p.name]));

  // Files by their own page, which decides who may open them, or, once that is in the trash or gone, by the first page
  // here that shows them (readAttachment); never one found infected, nor, while
  // files are checked, one not checked yet.
  const files: ExportAttachment[] = [];
  const filesLeftOut: string[] = [];
  const listed = await q<{ id: string; page_id: string; name: string; media_type: string; size: string; content_hash: string; verdict: string | null }>(
    `SELECT a.id, coalesce(own.id, shown.id) AS page_id, a.name, a.media_type, a.size, a.content_hash, s.verdict FROM app.attachment a
       LEFT JOIN app.file_scan s ON s.workspace_id = a.workspace_id AND s.content_hash = a.content_hash
       LEFT JOIN app.page own ON own.id = a.page_id AND own.trashed_at IS NULL
       LEFT JOIN LATERAL (SELECT min(s.page_id) AS id FROM app.attachment_shown s WHERE own.id IS NULL AND s.attachment_id = a.id AND s.page_id = ANY($2)) shown ON true
     WHERE a.workspace_id = $1 AND coalesce(own.id, shown.id) = ANY($2) ORDER BY a.id`,
    [workspaceId, pageIds],
  );
  const here = new Map<string, boolean>();
  for (const f of listed) {
    if (!here.has(f.content_hash)) here.set(f.content_hash, await has(workspaceId, f.content_hash));
    const why = f.verdict === "infected" ? "found to hold malware" : scanned && f.verdict === null ? "not yet checked for malware" : here.get(f.content_hash) !== true ? "missing from the server" : null;
    if (why === null) files.push({ id: f.id, pageId: f.page_id, name: f.name, mediaType: f.media_type, size: Number(f.size), sha256: f.content_hash });
    else filesLeftOut.push(`${f.name}: ${why}`);
  }

  const sizes = await q<{ page_id: string; bytes: string }>(
    `SELECT b.page_id, octet_length(b.snapshot) + coalesce((SELECT sum(octet_length(u.update)) FROM page_bodies.page_update u WHERE u.page_id = b.page_id), 0) AS bytes
     FROM page_bodies.page_body b WHERE b.page_id = ANY($1) ORDER BY b.page_id`,
    [pageIds],
  );
  // As the archive holds them: a file once under each name it has, though the disk holds its bytes once.
  const fileBytes = [...new Map(files.map((f) => [filePath(f.sha256, f.name), f.size])).values()].reduce((n, size) => n + size, 0);
  const [records] = await q<{ bytes: string }>(
    `SELECT (SELECT coalesce(sum(octet_length(cells::text) + octet_length(unconverted::text) + $2), 0) FROM app.row_values WHERE database_id = ANY($1))
          + (SELECT count(id) * $2 FROM app.relation_edge WHERE database_id = ANY($1))
          + (SELECT coalesce(sum(octet_length(c.body::text) + $2), 0) FROM app.comment c JOIN app.comment_thread t ON t.id = c.thread_id WHERE t.page_id = ANY($1)) AS bytes`,
    [pageIds, RECORD_BYTES],
  );
  await room(fileBytes + Number(records!.bytes) + sizes.reduce((n, s) => n + Number(s.bytes), 0));

  const bodies: Record<string, Ref[]> = {};
  const readBodies = async (ids: string[]) => {
    const rows = await q<{ page_id: string; snapshot: Buffer; updates: Buffer[] }>(
      `SELECT b.page_id, b.snapshot, ARRAY(SELECT u.update FROM page_bodies.page_update u WHERE u.page_id = b.page_id ORDER BY u.seq) AS updates
       FROM page_bodies.page_body b WHERE b.page_id = ANY($1)`,
      [ids],
    );
    for (const r of rows) {
      const refs: Ref[] = [];
      for (const part of [r.snapshot, ...r.updates]) refs.push(await spool.put(part));
      bodies[r.page_id] = refs;
    }
  };
  let batch: string[] = [];
  let bytes = 0;
  for (const s of sizes) {
    if (batch.length > 0 && bytes + Number(s.bytes) > BODIES_AT_ONCE) {
      await readBodies(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(s.page_id);
    bytes += Number(s.bytes);
  }
  if (batch.length > 0) await readBodies(batch);

  const databases: Record<string, Ref> = {};
  const databaseIds = pages.filter((p) => p.kind === "database").map((p) => p.id);
  // A relation's backlink edges are mirrors the server writes itself, known by their ids; only the edges they mirror
  // are written. A mirror and its edge are usually in different databases, so every one is known first.
  const edges = await q<{ id: string; database_id: string; property_id: string; from_row: string; to_row: string }>(
    "SELECT id, database_id, property_id, from_row, to_row FROM app.relation_edge WHERE database_id = ANY($1) ORDER BY id",
    [databaseIds],
  );
  const mirrors = new Set(edges.map((e) => mirrorId(e.id)));
  const edgesOf = new Map<string, typeof edges>();
  for (const e of edges) {
    if (mirrors.has(e.id)) continue;
    const list = edgesOf.get(e.database_id) ?? [];
    list.push(e);
    edgesOf.set(e.database_id, list);
  }
  for (const id of databaseIds) {
    const properties = await q<{ position: string; property: Property }>("SELECT position, property FROM app.database_property WHERE database_id = $1 ORDER BY id", [id]);
    const formulas = await q<{ id: string; language_version: number; source: string; disabled: boolean }>("SELECT id, language_version, source, disabled FROM app.formula_definition WHERE database_id = $1 ORDER BY id", [id]);
    const views = await q<{ position: string; view: View }>("SELECT position, view FROM app.database_view WHERE database_id = $1 ORDER BY id", [id]);
    const rows = await q<{ id: string; cells: Record<string, unknown>; unconverted: Record<string, unknown> }>("SELECT id, cells, unconverted FROM app.row_values WHERE database_id = $1 ORDER BY id", [id]);
    databases[id] = await spool.json({
      id,
      properties,
      formulas: formulas.map((f) => ({ propertyId: f.id, languageVersion: f.language_version, source: f.source, disabled: f.disabled })),
      views,
      rows,
      edges: (edgesOf.get(id) ?? []).map((e) => ({ id: e.id, propertyId: e.property_id, fromRow: e.from_row, toRow: e.to_row })),
    });
  }

  const threads: Record<string, Ref> = {};
  for (const ids of chunks(pageIds, PAGES_AT_ONCE)) {
    const found = await q<{ id: string; page_id: string; block_id: string; anchor_start: string | null; anchor_end: string | null; quote: string; created_at: Date; resolved_at: Date | null }>(
      "SELECT id, page_id, block_id, anchor_start, anchor_end, quote, created_at, resolved_at FROM app.comment_thread WHERE page_id = ANY($1) ORDER BY created_at, id",
      [ids],
    );
    if (found.length === 0) continue;
    const comments = await q<{ id: string; thread_id: string; author_id: string | null; body: unknown; edited_at: Date | null; created_at: Date }>(
      "SELECT id, thread_id, author_id, body, edited_at, created_at FROM app.comment WHERE thread_id = ANY($1) ORDER BY created_at, id",
      [found.map((t) => t.id)],
    );
    const byThread = new Map<string, SpooledThread>();
    const byPage = new Map<string, SpooledThread[]>();
    for (const t of found) {
      const anchor = t.anchor_start === null || t.anchor_end === null ? null : { start: t.anchor_start, end: t.anchor_end };
      const thread: SpooledThread = { id: t.id, blockId: t.block_id, anchor, quote: t.quote, createdAt: iso(t.created_at), resolvedAt: t.resolved_at === null ? null : iso(t.resolved_at), comments: [] };
      byThread.set(t.id, thread);
      byPage.set(t.page_id, [...(byPage.get(t.page_id) ?? []), thread]);
    }
    for (const c of comments) {
      const authorName = c.author_id === null ? DELETED_ACCOUNT : (nameOf.get(c.author_id) ?? FORMER_MEMBER);
      byThread.get(c.thread_id)!.comments.push({ id: c.id, authorId: c.author_id, authorName, createdAt: iso(c.created_at), editedAt: c.edited_at === null ? null : iso(c.edited_at), body: c.body });
    }
    for (const [pageId, list] of byPage) threads[pageId] = await spool.json(list);
  }

  return {
    scope,
    workspace: { id: workspaceId, name: me.workspace },
    exportedAt: iso(me.at),
    exporter: { id: userId, name: me.name ?? FORMER_MEMBER },
    people,
    pages,
    attachments: files,
    leftOut: LEFT_OUT[scope],
    filesLeftOut: filesLeftOut.sort(),
    bodies,
    databases,
    threads,
  };
}
