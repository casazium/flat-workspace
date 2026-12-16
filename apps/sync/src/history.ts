import { decodeDoc, yDocToDoc } from "@workspace/editor";
import { PLAN_LIMITS } from "@workspace/schema/plans";
import type { AgentNote } from "@workspace/tokens";
import type pg from "pg";
import * as Y from "yjs";
import { isValid, repair } from "./repair.ts";

/**
 * A page's versions (docs/design/m5-comments.md, "Page history"; M5 PR 4; decision 0068): whole copies of its body in
 * `page_bodies.page_history`, with its title then and who had edited since the one before. The page service keeps
 * them; apps/server lists, reads and restores them for people who can edit the page.
 *
 * A version is kept at most every HISTORY_INTERVAL_MS of editing. What that leaves out isn't lost: the stored
 * snapshot says whether a version holds it, and one left alone that long is kept before newer edits replace it.
 */
export const HISTORY_INTERVAL_MS = 10 * 60 * 1000;
/**
 * How long versions are kept depends on the workspace's plan, and is worked out when they are read and pruned, from
 * the log of its plan changes (`app.workspace_history_days`, migration 0035; decision 0088): the longest history the
 * workspace has had on any day in the last 90. Nothing about it is stamped on a version when it is kept.
 */
const FREE_DAYS = PLAN_LIMITS.free.historyDays;
/** SQL: the oldest a version of page `p` (a row of app.page) may be at `$at` and still be kept. */
const cutoff = (at: string) => `${at}::timestamptz - make_interval(days => app.workspace_history_days(p.workspace_id, ${at}::timestamptz, ${FREE_DAYS}))`;

/**
 * `edits`: kept while people were editing. `agent`: the page just after an agent changed it (M6 PR 2b). Others: the
 * page just before a restore, a re-import or a repair.
 */
export type VersionKind = "edits" | "restore" | "import" | "repair" | "agent";
/**
 * Set by a token (packages/tokens): the page's state is kept before this connection first changes it; for an agent,
 * before each change, with the page after it kept too (keepAgentVersion).
 */
export type Before = { kind: "restore" | "import"; snapshot: Uint8Array } | { kind: "agent"; snapshot: Uint8Array; agent: AgentNote };
export type KeepOptions = { historyIntervalMs?: number | undefined };

type Queryable = Pick<pg.ClientBase, "query">;

const INSERT = `INSERT INTO page_bodies.page_history (page_id, taken_at, snapshot, kind, title, authors, note)
  VALUES ($1, COALESCE($2::timestamptz, clock_timestamp()), $3, $4, $5, $6, $7)
  ON CONFLICT (page_id, taken_at) DO NOTHING`;

type Body = { title: string; unkept: string[] | null; unkept_title: string | null; compacted_at: string; settled: boolean; authors: string[]; last_seq: string; changed: boolean };

/** The stored snapshot's standing, and who sent the updates no version counts yet. The caller holds the body's row. */
async function standing(db: Queryable, pageId: string, intervalMs: number): Promise<Body> {
  const found = await db.query<Body>(
    `SELECT p.title, b.unkept_authors AS unkept, b.unkept_title, b.compacted_at::text,
            -- Left alone since, and not a page nobody has written in yet (an empty Yjs document is two bytes).
            b.compacted_at <= clock_timestamp() - make_interval(secs => $2::double precision / 1000) AND length(b.snapshot) > 2 AS settled,
            ARRAY(SELECT DISTINCT author_id FROM page_bodies.page_update WHERE page_id = $1 AND seq > b.credited_seq AND author_id IS NOT NULL ORDER BY 1) AS authors,
            EXISTS (SELECT 1 FROM page_bodies.page_update WHERE page_id = $1 AND seq > b.credited_seq) AS changed,
            GREATEST(b.credited_seq, (SELECT max(seq) FROM page_bodies.page_update WHERE page_id = $1)) AS last_seq
     FROM page_bodies.page_body b JOIN app.page p ON p.id = b.page_id WHERE b.page_id = $1`,
    [pageId, intervalMs],
  );
  return found.rows[0]!;
}

const union = (a: readonly string[], b: readonly string[]) => [...new Set([...a, ...b])].sort();

/**
 * Keeps `snapshot` as a version. If the stored snapshot was left alone for the interval without being in one, that is
 * kept first, dated when it was stored. The caller holds the body's row FOR UPDATE, and stores nothing in between.
 */
export async function keepVersion(db: Queryable, pageId: string, kind: VersionKind, snapshot: Uint8Array, { historyIntervalMs = HISTORY_INTERVAL_MS }: KeepOptions = {}, note: object | null = null): Promise<void> {
  const body = await standing(db, pageId, historyIntervalMs);
  let carried = body.unkept ?? [];
  // With nothing written since, the new version is that same text, so one will do.
  if (body.unkept !== null && body.settled && body.changed) {
    const stored = await db.query<{ snapshot: Buffer }>("SELECT snapshot FROM page_bodies.page_body WHERE page_id = $1", [pageId]);
    await db.query(INSERT, [pageId, body.compacted_at, stored.rows[0]!.snapshot, "edits", body.unkept_title, carried, null]);
    carried = [];
  }
  await db.query(INSERT, [pageId, null, snapshot, kind, body.title, union(carried, body.authors), note === null ? null : JSON.stringify(note)]);
  await db.query("UPDATE page_bodies.page_body SET unkept_authors = NULL, unkept_title = NULL, credited_seq = $2 WHERE page_id = $1", [pageId, body.last_seq]);
}

/**
 * An agent's change (M6 PR 2b; decision 0081), in the transaction that stores it. What people wrote since the last
 * version is kept first, as `edits`, so their words and the agent's are never in one version; then the page after the
 * change is kept as an `agent` version, or, if the newest version is this same chat's or token's agent version from
 * less than HISTORY_INTERVAL_MS ago, that one is brought up to date instead. The caller holds the body's row FOR
 * UPDATE, and calls keepAgentBefore before inserting the update and keepAgentAfter with its seq after.
 */
export async function keepAgentBefore(db: Queryable, pageId: string, before: Uint8Array, keep: KeepOptions = {}): Promise<void> {
  const body = await standing(db, pageId, keep.historyIntervalMs ?? HISTORY_INTERVAL_MS);
  // A page nobody has written in yet (an empty Yjs document is two bytes) has nothing to keep.
  if (body.changed || (body.unkept !== null && before.length > 2)) await keepVersion(db, pageId, "edits", before, keep);
}

export async function keepAgentAfter(
  db: Queryable,
  pageId: string,
  after: Uint8Array,
  seq: number,
  author: string | null,
  agent: AgentNote,
  { historyIntervalMs = HISTORY_INTERVAL_MS }: KeepOptions = {},
): Promise<void> {
  const authors = author === null ? [] : [author];
  const updated = await db.query(
    `UPDATE page_bodies.page_history h SET snapshot = $2, taken_at = clock_timestamp(), title = p.title,
            authors = ARRAY(SELECT DISTINCT a FROM unnest(h.authors || $3::text[]) a ORDER BY 1)
       FROM app.page p
      WHERE p.id = $1 AND h.page_id = $1 AND h.kind = 'agent' AND h.note ->> 'via' = $4 AND h.note ->> 'key' = $5 AND h.authors = $3::text[]
        AND h.taken_at > clock_timestamp() - make_interval(secs => $6::double precision / 1000)
        AND h.taken_at = (SELECT max(taken_at) FROM page_bodies.page_history WHERE page_id = $1)`,
    [pageId, after, authors, agent.via, agent.key, historyIntervalMs],
  );
  if (updated.rowCount === 0) {
    const title = await db.query<{ title: string }>("SELECT title FROM app.page WHERE id = $1", [pageId]);
    await db.query(INSERT, [pageId, null, after, "agent", title.rows[0]?.title ?? null, authors, JSON.stringify(agent)]);
  }
  // Everything up to the agent's change is in a version now.
  await db.query("UPDATE page_bodies.page_body SET unkept_authors = NULL, unkept_title = NULL, credited_seq = GREATEST(credited_seq, $2) WHERE page_id = $1", [pageId, seq]);
}

/** Notes that the snapshot about to be stored is in no version, with who edited since the last one. */
export async function leaveUnkept(db: Queryable, pageId: string): Promise<void> {
  const body = await standing(db, pageId, HISTORY_INTERVAL_MS);
  // Nothing since the last version (an agent's change is in its own): the snapshot about to be stored is in one.
  if (!body.changed) return;
  await db.query("UPDATE page_bodies.page_body SET unkept_authors = $2, unkept_title = $3, credited_seq = $4 WHERE page_id = $1", [pageId, union(body.unkept ?? [], body.authors), body.title, body.last_seq]);
}

/** Deletes versions older than their workspaces keep at `now`. Returns how many went. */
export async function pruneHistory(pool: Queryable, now: Date = new Date()): Promise<number> {
  const res = await pool.query(
    `WITH w AS (SELECT id AS workspace_id, $1::timestamptz - make_interval(days => app.workspace_history_days(id, $1::timestamptz, ${FREE_DAYS})) AS oldest FROM app.workspace)
     DELETE FROM page_bodies.page_history h USING app.page p, w
      WHERE p.id = h.page_id AND w.workspace_id = p.workspace_id AND h.taken_at < w.oldest`,
    [now],
  );
  return res.rowCount ?? 0;
}

/** How an agent version's agent was reached; the chat's or token's key stays on the server. */
export type VersionAgent = { via: AgentNote["via"]; name: string | null };
export type Version = { id: string; takenAt: Date; kind: VersionKind; title: string | null; authors: string[]; agent?: VersionAgent };
type VersionRow = { id: string; taken_at: Date; kind: VersionKind; title: string | null; authors: string[]; note: unknown };
const agentOf = (note: unknown): VersionAgent => {
  const { via, name } = (note ?? {}) as { via?: unknown; name?: unknown };
  return { via: via === "mcp" ? "mcp" : "chat", name: typeof name === "string" ? name : null };
};
const versionOf = (r: VersionRow): Version => ({ id: r.id, takenAt: r.taken_at, kind: r.kind, title: r.title, authors: r.authors, ...(r.kind === "agent" ? { agent: agentOf(r.note) } : {}) });

/** A page's versions, newest first, after the one named `after` if given. */
export async function listVersions(pool: Queryable, pageId: string, { after = null, limit }: { after?: string | null; limit: number }): Promise<Version[]> {
  const { rows } = await pool.query<VersionRow>(
    `SELECT h.id, h.taken_at, h.kind, h.title, h.authors, h.note FROM page_bodies.page_history h JOIN app.page p ON p.id = h.page_id
     WHERE h.page_id = $1 AND h.taken_at >= ${cutoff("clock_timestamp()")}
       AND ($2::text IS NULL OR h.taken_at < (SELECT taken_at FROM page_bodies.page_history WHERE page_id = $1 AND id = $2))
     ORDER BY h.taken_at DESC LIMIT $3`,
    [pageId, after, limit],
  );
  return rows.map(versionOf);
}

/** One of the page's versions, with its body as stored; null if the page has no such version, or it has expired. */
export async function readVersion(pool: Queryable, pageId: string, id: string): Promise<(Version & { snapshot: Uint8Array }) | null> {
  const { rows } = await pool.query<VersionRow & { snapshot: Buffer }>(`SELECT h.id, h.taken_at, h.kind, h.title, h.authors, h.note, h.snapshot FROM page_bodies.page_history h JOIN app.page p ON p.id = h.page_id
     WHERE h.page_id = $1 AND h.id = $2 AND h.taken_at >= ${cutoff("clock_timestamp()")}`, [pageId, id]);
  const row = rows[0];
  return row === undefined ? null : { ...versionOf(row), snapshot: new Uint8Array(row.snapshot) };
}

/**
 * Whether a re-import replaced the page's body since its oldest version. An imported block's id is its position in the
 * file, so versions on either side of one can give the same id to different blocks (decision 0070).
 */
export async function wasReimported(pool: Queryable, pageId: string): Promise<boolean> {
  return (await pool.query("SELECT 1 FROM page_bodies.page_history WHERE page_id = $1 AND kind = 'import' LIMIT 1", [pageId])).rows.length > 0;
}

/**
 * A stored body as our document's JSON. One that breaks the document's rules, as the copies kept before a repair do,
 * is read as the repair would leave it. Throws CorruptPage or DocumentError when even that can't be read.
 */
export function bodyDoc(snapshot: Uint8Array): object {
  const ydoc = decodeDoc(snapshot);
  try {
    if (!isValid(ydoc)) Y.applyUpdate(ydoc, repair(ydoc).update);
    return yDocToDoc(ydoc).toJSON() as object;
  } finally {
    ydoc.destroy();
  }
}
