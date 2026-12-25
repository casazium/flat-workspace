import type pg from "pg";
import { decodeDoc, yDocToDoc } from "@workspace/editor";
import { applyUpload } from "../upload/apply.ts";
import { hashOp, type Op } from "../upload/parse.ts";
import { bodyHashNow, storedBody } from "./earlier.ts";
import { ImportError, loadJob, OPEN_STATES, type Asker, type Job } from "./jobs.ts";

/**
 * Taking an import back (docs/design/guided-import.md, part 4; decision 0154): what it made goes to the trash, as the
 * person asking, less anything changed in the workspace since. `import_made` holds each page as the import wrote it;
 * what differs now stays, with everything that holds it, and a table is one thing: a change anywhere in it keeps it
 * whole. All of it is one transaction and one stamp in the trash, so nothing is ever half taken back, and restoring a
 * page brings back everything that went with it.
 */

/** Why a page stays, the first that holds. */
export type Why = "words" | "place" | "table" | "shared" | "comments" | "added" | "holds" | "inside";
export type Stays = { id: string; title: string; kind: "page" | "database"; why: Why };
export type Counts = { pages: number; databases: number; rows: number };
/** What taking the import back would do now. `stays` names at most MAX_NAMED of `stayed`: the ones the asker may see. */
export type Look = { goes: Counts; stayed: number; stays: Stays[]; trashed: number };
export type TakenBack = Counts & { at: string; stayed: number };
export const MAX_NAMED = 50;

/**
 * A page as an import wrote it, as one hash: its name, icon and place; a row's cells; a table's columns and views (a
 * formula is a column too, and imports make none). Changing this query makes everything imported before look changed, which only means it stays. `p` is the page.
 */
const MARK = `md5(jsonb_build_array(p.title, p.icon, p.parent_id, p.sort_key, p.scope, p.owner_id,
  (SELECT jsonb_build_array(v.cells, v.unconverted) FROM app.row_values v WHERE v.id = p.id),
  CASE WHEN p.kind = 'database' THEN jsonb_build_array(
    (SELECT jsonb_agg(jsonb_build_array(d.id, d.position, d.property) ORDER BY d.id) FROM app.database_property d WHERE d.database_id = p.id),
    (SELECT jsonb_agg(jsonb_build_array(w.id, w.position, w.view) ORDER BY w.id) FROM app.database_view w WHERE w.database_id = p.id)) END)::text)`;

/** Records the pages a batch made, as they are at its end, in its transaction. `hashes`: each body's, by page. */
export async function recordMade(db: pg.ClientBase, jobId: string, pageIds: readonly string[], hashes: ReadonlyMap<string, string>): Promise<void> {
  if (pageIds.length === 0) return;
  await db.query(
    `INSERT INTO app.import_made (job_id, page_id, parent_id, mark, body_mark, body_hash)
     SELECT $1, p.id, p.parent_id, ${MARK}, md5(b.snapshot), t.hash
     FROM unnest($2::text[], $3::text[]) AS t(id, hash) JOIN app.page p ON p.id = t.id LEFT JOIN page_bodies.page_body b ON b.page_id = p.id
     ON CONFLICT DO NOTHING`,
    [jobId, pageIds, pageIds.map((id) => hashes.get(id) ?? null)],
  );
}

type Found = {
  id: string;
  /** Null once deleted for good. */
  kind: "page" | "database" | "row" | null;
  parent: string | null;
  title: string;
  made: boolean;
  /** In the trash, and not by the taking back under way. */
  trashed: boolean;
  same: boolean;
  moved: boolean;
  shared: boolean;
  comments: boolean;
  /** Its body isn't byte for byte as written: opened since, edited or not. */
  body: "same" | "look";
  body_hash: string | null;
  /** Another table has a column of links to this one. */
  linked: boolean;
  /** Whose Private section it is in now. */
  owner: string | null;
};

/**
 * What the import made, and what is under it now that it didn't make. `stamp`: pages trashed then count as not
 * trashed, for looking again after the change.
 */
async function find(db: pg.Pool | pg.ClientBase, jobId: string, stamp: Date | null): Promise<Found[]> {
  const { rows } = await db.query<Found>(
    `SELECT m.page_id AS id, p.kind, CASE WHEN p.id IS NULL THEN m.parent_id ELSE p.parent_id END AS parent, coalesce(p.title, '') AS title, true AS made,
       p.trashed_at IS NOT NULL AND p.trashed_at IS DISTINCT FROM $2 AS trashed,
       p.id IS NOT NULL AND m.mark = ${MARK} AS same,
       p.id IS NOT NULL AND p.parent_id IS DISTINCT FROM m.parent_id AS moved,
       EXISTS (SELECT 1 FROM app.page_share s WHERE s.page_id = p.id) OR EXISTS (SELECT 1 FROM app.page_link l WHERE l.page_id = p.id AND l.revoked_at IS NULL) AS shared,
       EXISTS (SELECT 1 FROM app.comment_thread c WHERE c.page_id = p.id) AS comments,
       CASE WHEN md5(b.snapshot) IS NOT DISTINCT FROM m.body_mark AND NOT EXISTS (SELECT 1 FROM page_bodies.page_update u WHERE u.page_id = p.id) THEN 'same' ELSE 'look' END AS body,
       m.body_hash,
       p.kind = 'database' AND EXISTS (SELECT 1 FROM app.database_property d WHERE d.workspace_id = p.workspace_id AND d.database_id <> p.id AND d.property ->> 'type' = 'relation' AND d.property ->> 'targetDatabaseId' = p.id AND d.property ->> 'deletedAt' IS NULL) AS linked, p.owner_id AS owner
     FROM app.import_made m LEFT JOIN app.page p ON p.id = m.page_id LEFT JOIN page_bodies.page_body b ON b.page_id = p.id WHERE m.job_id = $1
     UNION ALL
     SELECT p.id, p.kind, p.parent_id, '', false, p.trashed_at IS NOT NULL AND p.trashed_at IS DISTINCT FROM $2, false, false, false, false, 'same', NULL, false, NULL
     FROM app.page p JOIN app.import_made m ON m.job_id = $1 AND m.page_id = p.parent_id
     WHERE p.workspace_id = (SELECT workspace_id FROM app.import_job WHERE id = $1) AND NOT EXISTS (SELECT 1 FROM app.import_made x WHERE x.job_id = $1 AND x.page_id = p.id)`,
    [jobId, stamp],
  );
  return rows;
}

/** Whether a page made without a body has words now: opening one gives it an empty body. */
async function hasWords(db: pg.Pool | pg.ClientBase, pageId: string): Promise<boolean> {
  const stored = await storedBody(db, pageId);
  if (stored === null) return false;
  try {
    const ydoc = decodeDoc(stored[0]!, ...stored.slice(1));
    try {
      const content = (yDocToDoc(ydoc).toJSON() as { content?: { type: string; content?: unknown[] }[] }).content ?? [];
      return content.some((block) => block.type !== "paragraph" || (block.content ?? []).length > 0);
    } finally {
      ydoc.destroy();
    }
  } catch {
    // One that can't be read isn't one the import wrote.
    return true;
  }
}

type Decision = { roots: string[]; goes: Found[]; stays: Map<string, Why>; found: Map<string, Found> };

/** What goes to the trash, by its topmost pages, and what stays and why. */
async function decide(db: pg.Pool | pg.ClientBase, jobId: string, stamp: Date | null): Promise<Decision> {
  const all = await find(db, jobId, stamp);
  const found = new Map(all.map((f) => [f.id, f]));
  const stays = new Map<string, Why>();
  const table = (f: Found): Found | undefined => {
    const parent = f.parent === null ? undefined : found.get(f.parent);
    return parent?.made === true && parent.kind === "database" ? parent : undefined;
  };
  const whyOf = async (f: Found): Promise<Why | null> => {
    if (!f.same) return f.kind === "page" ? "place" : "table";
    if (f.body === "look" && (f.body_hash === null ? await hasWords(db, f.id) : (await bodyHashNow(db, f.id)) !== f.body_hash)) return "words";
    if (f.linked) return "table";
    if (f.shared) return "shared";
    return f.comments ? "comments" : null;
  };
  for (const f of all) {
    const holder = table(f);
    if (f.made && f.kind === null) {
      // A row deleted for good changes its table; a page deleted is just gone.
      if (holder !== undefined && !holder.trashed && !stays.has(holder.id)) stays.set(holder.id, "table");
      continue;
    }
    if (!f.made) {
      if (!f.trashed && f.parent !== null && !stays.has(f.parent)) stays.set(f.parent, holder === undefined ? "added" : "table");
      continue;
    }
    if (f.trashed) {
      if (holder !== undefined && !holder.trashed && !stays.has(holder.id)) stays.set(holder.id, "table");
      continue;
    }
    const why = await whyOf(f);
    if (why === null) continue;
    // A table is one thing: what changed in a row keeps the whole of it.
    const kept = holder ?? f;
    if (!stays.has(kept.id)) stays.set(kept.id, why);
  }

  const children = new Map<string, Found[]>();
  for (const f of all) if (f.parent !== null) children.set(f.parent, [...(children.get(f.parent) ?? []), f]);
  // What holds something that stays, stays too: the trash takes everything under a page.
  for (const id of [...stays.keys()]) {
    for (let up = found.get(id)!.parent; up !== null && found.has(up) && !stays.has(up); up = found.get(up)!.parent) stays.set(up, "holds");
  }
  // What someone shared or put somewhere else stays with everything under it. So does a table, whatever keeps it: a
  // change to a page inside one of its rows would otherwise leave it with that row alone.
  const whole = [...stays.keys()].filter((id) => {
    const f = found.get(id)!;
    return f.kind === "database" || f.shared || f.moved;
  });
  for (let id = whole.pop(); id !== undefined; id = whole.pop()) {
    for (const child of children.get(id) ?? []) {
      if (!child.made || child.trashed || child.kind === null) continue;
      if (!stays.has(child.id)) stays.set(child.id, "inside");
      whole.push(child.id);
    }
  }
  const goes = all.filter((f) => f.made && f.kind !== null && !f.trashed && !stays.has(f.id));
  const going = new Set(goes.map((f) => f.id));
  return { roots: goes.filter((f) => f.parent === null || !going.has(f.parent)).map((f) => f.id), goes, stays, found };
}

/** Why the import can't be taken back by this person, in their words, or null when it can. */
export async function refusal(db: pg.Pool | pg.ClientBase, job: Job, asker: Asker): Promise<string | null> {
  if (OPEN_STATES.includes(job.state)) return "This import is still open. Cancel it first, then take it back.";
  if (job.takenBack !== null) return "This import was already taken back.";
  if (job.createdBy !== asker.userId && job.choices?.destination.scope === "private") return "Only the member whose Private pages these are can take this import back.";
  if (job.preview?.export !== undefined) return "An import of a whole workspace can't be taken back in one go.";
  if (job.changedEarlier) return "This import may have changed pages an earlier import made, so it can't be taken back.";
  if (job.recorded < job.cursor) return "This import is from before imports could be taken back.";
  const { rows } = await db.query<{ made: boolean; later: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM app.import_made WHERE job_id = $1) AS made,
       EXISTS (SELECT 1 FROM app.import_made m JOIN app.import_item i ON i.page_id = m.page_id WHERE m.job_id = $1 AND i.job_id <> $1) AS later`,
    [job.id],
  );
  if (!rows[0]!.made) return "There's no record of any page this import made.";
  return rows[0]!.later ? "A later import changed what this one made, so it can't be taken back." : null;
}

const countsOf = (goes: readonly Found[]): Counts => {
  const of = (kind: Found["kind"]) => goes.filter((f) => f.kind === kind).length;
  return { pages: of("page"), databases: of("database"), rows: of("row") };
};
/** Pages and tables that stay; a table's rows are part of it. */
const staying = (d: Decision): Found[] => [...d.stays.keys()].map((id) => d.found.get(id)!).filter((f) => f.made && f.kind !== "row");

/** What taking the import back would do now. */
export async function lookBack(pool: pg.Pool, job: Job, asker: Asker): Promise<Look> {
  const no = await refusal(pool, job, asker);
  if (no !== null) throw new ImportError(409, no);
  const d = await decide(pool, job.id, null);
  const stay = staying(d);
  // Changed here first: what only holds or is in one of those follows from it.
  const last = (why: Why) => (why === "holds" || why === "inside" ? 1 : 0);
  const stays = stay
    .filter((f) => f.owner === null || f.owner === asker.userId)
    .map((f): Stays => ({ id: f.id, title: f.title, kind: f.kind as "page" | "database", why: d.stays.get(f.id)! }))
    .sort((a, b) => last(a.why) - last(b.why) || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
  return { goes: countsOf(d.goes), stayed: stay.length, stays: stays.slice(0, MAX_NAMED), trashed: [...d.found.values()].filter((f) => f.made && f.trashed && f.kind !== "row").length };
}

/** Something it would take was changed between deciding and doing, or it was just taken back: nothing is done, and it is looked at again. */
class ChangedMeanwhile extends Error {
  override name = "ChangedMeanwhile";
}
const TRIES = 3;

/** Changes whenever an import in the workspace is taken back. */
export async function lastTakenBack(db: pg.Pool | pg.ClientBase, workspaceId: string): Promise<string> {
  const { rows } = await db.query<{ last: string }>("SELECT concat(count(taken_back), ' ', max(taken_back ->> 'at')) AS last FROM app.import_job WHERE workspace_id = $1", [workspaceId]);
  return rows[0]!.last;
}

/** Takes the import back, as the asker, in one transaction. Asked again, answers what the first time did. */
export async function takeBack(pool: pg.Pool, jobId: string, asker: Asker, now: () => number = Date.now): Promise<TakenBack> {
  for (let tried = 1; ; tried++) {
    const job = await loadJob(pool, jobId);
    if (job === null) throw new ImportError(404, "import not found");
    if (job.takenBack !== null) return job.takenBack;
    const no = await refusal(pool, job, asker);
    if (no !== null) throw new ImportError(409, no);
    const planned = await decide(pool, jobId, null);
    if (planned.goes.length === 0 && ![...planned.found.values()].some((f) => f.made && f.trashed)) {
      throw new ImportError(409, "Nothing to take back: everything this import made was changed or deleted since.");
    }
    const at = now();
    const stamp = new Date(at);
    const ops = planned.roots.map((id): Op => {
      const op = { op: "PATCH" as const, table: "page" as const, id, data: { trashed_at: stamp.toISOString() } };
      return { ...op, opId: `trash.${id}`, createdAt: at, hash: hashOp(op) };
    });
    let done: TakenBack | null = null;
    try {
      await applyUpload(pool, asker.userId, { installId: `back.${jobId}.${at}`, ops }, {
        now: at,
        within: async (db, results) => {
          const held = await loadJob(db, jobId, true);
          if (held === null) throw new ImportError(404, "import not found");
          const refused = results.filter((r) => r.status !== "applied");
          if (refused.some((r) => r.status === "rejected:too_large")) throw new ImportError(409, "Too many of these pages are shared with guests to go to the trash at once. Move them there yourself, a few at a time.");
          if (refused.some((r) => r.status === "rejected:forbidden")) throw new ImportError(403, "You can't move some of these pages to the trash.");
          if (refused.length > 0) throw new ChangedMeanwhile();
          const open = await db.query("SELECT 1 FROM app.import_job WHERE workspace_id = $1 AND state = 'writing' LIMIT 1", [job.workspaceId]);
          if (open.rows.length > 0) throw new ImportError(409, "Another import is still running. Take this one back when it's done.");
          // Again, now that nobody else can change these pages: an edit saved since would go to the trash unseen. The
          // workspace's lock holds off uploads but not the page service, which saves words a page at a time. Bodies
          // first, as it does: tidying one, it holds the body and then needs the page. Then the pages, so none gets its
          // first body; then a body made in between, without waiting, since whoever holds it may be waiting for the page.
          const going = planned.goes.map((f) => f.id);
          const bodies = "SELECT 1 FROM page_bodies.page_body WHERE page_id = ANY($1) ORDER BY page_id FOR UPDATE";
          await db.query(bodies, [going]);
          await db.query("SELECT 1 FROM app.page WHERE id = ANY($1) ORDER BY id FOR UPDATE", [going]);
          await db.query(`${bodies} NOWAIT`, [going]).catch((error: { code?: string }) => {
            throw error.code === "55P03" ? new ChangedMeanwhile() : error;
          });
          const after = await decide(db, jobId, stamp);
          const same = after.goes.length === planned.goes.length && after.goes.every((f) => !planned.stays.has(f.id));
          if (!same || (await refusal(db, held, asker)) !== null) throw new ChangedMeanwhile();
          await db.query(
            `UPDATE app.import_item i SET taken_back_at = p.trashed_at FROM app.import_made m JOIN app.page p ON p.id = m.page_id
             WHERE m.job_id = $1 AND i.page_id = m.page_id AND p.trashed_at IS NOT NULL`,
            [jobId],
          );
          done = { at: stamp.toISOString(), ...countsOf(after.goes), stayed: staying(after).length };
          await db.query("UPDATE app.import_job SET taken_back = $2, updated_at = now() WHERE id = $1", [jobId, done]);
        },
      });
      return done!;
    } catch (error) {
      if (!(error instanceof ChangedMeanwhile)) throw error;
      if (tried === TRIES) throw new ImportError(409, "Someone is changing these pages now, so nothing was taken back. Try again in a moment.");
    }
  }
}
