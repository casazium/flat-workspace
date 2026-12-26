import { linkedPage, loadLinkAccess, loadPageAccess, READABLE_PAGES_SQL } from "@workspace/db/access";
import { readVersion } from "@workspace/sync/history";
import type pg from "pg";
import { lockWorkspaces } from "../upload/store.ts";
import { filesNamed, idFinder, PAGE, PAGES, type PageRow } from "./removed.ts";

/**
 * Files outlive their page (docs/design/delete-for-good.md, part 1; decision 0159). A picture copied to another page
 * holds the same file's id. While the file's own page is there, that page decides who may open it. Once it is in the
 * trash or gone, whoever may open a page that shows the file may open the file.
 *
 * `app.attachment_shown` says which pages those are. A look fills it, by reading every page's stored bytes as the daily
 * check does (removed.ts, which fills it too). The database asks for looks itself, in `app.file_look`, as pages go to
 * the trash or are deleted, so nothing that does either has to remember to, and a restart forgets nothing.
 */

/** What a look reads: which files each page shows, and every file something names, a copy history is owed included. */
export type Reading = {
  /** Its place among looks, taken before anything was read. */
  readonly seq: string;
  /** When it began, by the database's clock. */
  readonly at: string;
  /** The asking it answers, if there was one as it began. */
  readonly asked: string | null;
  /** The files there were as it began. */
  readonly files: readonly string[];
  readonly named: Set<string>;
  /** Page and file, for each file a page shows. */
  readonly shown: Array<readonly [page: string, file: string]>;
};

export async function startReading(pool: pg.Pool, workspaceId: string): Promise<Reading> {
  const asked = await pool.query<{ asked: string | null }>("SELECT asked::text FROM app.file_look WHERE workspace_id = $1", [workspaceId]);
  const seq = await pool.query<{ seq: string; at: string }>("SELECT nextval('app.file_look_stamp')::text AS seq, now()::text AS at");
  const files = await pool.query<{ id: string }>("SELECT id FROM app.attachment WHERE workspace_id = $1", [workspaceId]);
  return { ...seq.rows[0]!, asked: asked.rows[0]?.asked ?? null, files: files.rows.map((r) => r.id), named: new Set(), shown: [] };
}

/** Adds what a stored page names to a reading. */
export function readInto(reading: Reading, pageId: string, page: PageRow, find: ReturnType<typeof idFinder>): void {
  for (const file of filesNamed({ ...page, unkept: false }, find)) {
    reading.named.add(file);
    reading.shown.push([pageId, file]);
  }
  // A copy history hasn't taken yet may become a version, so what it names is in use, though the page may not show it.
  if (page.unkept && page.updates.length > 0) find(page.snapshot, reading.named);
}

/**
 * Writes what a reading found, unless one begun later has been written. Holds the workspace's access lock, as whatever
 * deletes its pages does, then the uploads' lock, as whatever deletes its files does: imports take the two in this order.
 */
export async function writeShown(pool: pg.Pool, workspaceId: string, { seq, at, asked, files, named, shown }: Reading): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await lockWorkspaces(client, [workspaceId]);
    await client.query("SELECT pg_advisory_xact_lock(hashtext('attachments:' || $1))", [workspaceId]);
    await client.query("INSERT INTO app.file_look (workspace_id) VALUES ($1) ON CONFLICT DO NOTHING", [workspaceId]);
    const newer = await client.query("SELECT 1 FROM app.file_look WHERE workspace_id = $1 AND looked > $2 FOR UPDATE", [workspaceId, seq]);
    if (newer.rowCount === 0) {
      const pages = shown.map(([page]) => page);
      const theirs = shown.map(([, file]) => file);
      await client.query(
        `DELETE FROM app.attachment_shown s WHERE s.attachment_id = ANY($1)
            AND NOT EXISTS (SELECT 1 FROM unnest($2::text[], $3::text[]) AS n(page, file) WHERE n.file = s.attachment_id AND n.page = s.page_id)`,
        [files, pages, theirs],
      );
      // Pages and files deleted since the reading are left out.
      await client.query(
        `INSERT INTO app.attachment_shown (attachment_id, page_id)
         SELECT a.id, p.id FROM unnest($2::text[], $3::text[]) AS n(page, file)
           JOIN app.attachment a ON a.id = n.file AND a.workspace_id = $1 JOIN app.page p ON p.id = n.page AND p.workspace_id = $1
          WHERE a.page_id IS DISTINCT FROM p.id
         ON CONFLICT DO NOTHING`,
        [workspaceId, pages, theirs],
      );
      // A file nothing shows has its days counted from now, whatever they were while its page was there.
      await client.query(
        `WITH mine AS (
           SELECT id, id = ANY($3) AS named FROM app.attachment
            WHERE workspace_id = $1 AND page_id IS NULL AND id = ANY($2) AND (CASE WHEN id = ANY($3) THEN after_page IS DISTINCT FROM 'shown' ELSE after_page IS NULL END)
            ORDER BY id FOR UPDATE
         )
         UPDATE app.attachment a SET after_page = CASE WHEN mine.named THEN 'shown' ELSE 'alone' END, unused_days = 0 FROM mine WHERE a.id = mine.id`,
        [workspaceId, files, [...named]],
      );
      // Asked again since the reading began: it stays asked, and is looked at anew.
      await client.query(
        `UPDATE app.file_look SET looked = $2, looked_at = $4, asked = CASE WHEN asked = $3::bigint THEN NULL ELSE asked END, due_at = CASE WHEN asked IS NULL OR asked = $3::bigint THEN NULL ELSE GREATEST(due_at, $4::timestamptz + interval '10 seconds') END
          WHERE workspace_id = $1`,
        [workspaceId, seq, asked, at],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export type LookOptions = {
  /** Whether the server is closing: the look stops between two pages, having written nothing. */
  readonly stopped?: () => boolean;
  /** Tests act between the reading and the writing here. */
  readonly between?: () => Promise<void>;
};

/** Looks for a workspace's files on every page of it, and writes down where they are. False when it was stopped. */
export async function lookForFiles(pool: pg.Pool, workspaceId: string, { stopped = () => false, between = async () => {} }: LookOptions = {}): Promise<boolean> {
  const reading = await startReading(pool, workspaceId);
  if (reading.files.length > 0) {
    const find = idFinder(reading.files);
    const pages = await pool.query<{ id: string }>(PAGES, [workspaceId]);
    for (const { id } of pages.rows) {
      if (stopped()) return false;
      const { rows } = await pool.query<PageRow>(PAGE, [id]);
      if (rows[0] !== undefined) readInto(reading, id, rows[0], find);
    }
  }
  await between();
  if (stopped()) return false;
  await writeShown(pool, workspaceId, reading);
  return true;
}

/**
 * A look before an export, if the workspace has files whose own page is in the trash or gone: one may have been copied
 * to a page that is exported since the last look.
 */
export async function lookBeforeExport(pool: pg.Pool, workspaceId: string, signal: AbortSignal): Promise<void> {
  const strays = await pool.query("SELECT 1 FROM app.attachment a LEFT JOIN app.page p ON p.id = a.page_id WHERE a.workspace_id = $1 AND (p.id IS NULL OR p.trashed_at IS NOT NULL) LIMIT 1", [workspaceId]);
  if (strays.rowCount !== 0) await lookForFiles(pool, workspaceId, { stopped: () => signal.aborted });
}

/** How often the server looks whether anything was asked. */
export const LOOK_AGAIN_MS = 2_000;
/** A workspace whose look failed is left for this long. */
export const RETRY_MS = 60_000;
/** Readers' asking begins a look at most this often in a workspace, however many ask. */
const ASK_EVERY = "1 minute";
/** A save carries the time it began, and may only be there to read this long after. */
const SAVED_LATE = "10 seconds";

/**
 * Takes a workspace's look for this server, when it's still due: no other begins it for a minute, by when most are
 * done. Null when another server has it, or something holds its row. Returns when the claim ends.
 */
async function claim(pool: pg.Pool, workspaceId: string): Promise<string | null> {
  const { rows } = await pool.query<{ until: string }>(
    `UPDATE app.file_look SET due_at = now() + interval '1 minute'
      WHERE workspace_id = (SELECT workspace_id FROM app.file_look WHERE workspace_id = $1 AND due_at <= now() FOR UPDATE SKIP LOCKED) RETURNING due_at::text AS until`,
    [workspaceId],
  );
  return rows[0]?.until ?? null;
}

/** Looks at each workspace something asked about, one at a time. A deleted workspace waits until it is restored. */
export function startLooks({ pool, log, now = Date.now }: { pool: pg.Pool; log: (message: string) => void; now?: () => number }, everyMs = LOOK_AGAIN_MS): { stop: () => Promise<void> } {
  let stopping = false;
  let running: Promise<void> | null = null;
  const failed = new Map<string, number>();
  const run = async () => {
    const { rows } = await pool.query<{ id: string }>("SELECT w.id FROM app.file_look f JOIN app.workspace w ON w.id = f.workspace_id WHERE f.due_at <= now() AND w.deleted_at IS NULL ORDER BY f.due_at, f.asked");
    for (const { id } of rows) {
      if (stopping) return;
      if (now() < (failed.get(id) ?? 0)) continue;
      const until = await claim(pool, id);
      if (until === null) continue;
      let done = false;
      try {
        done = await lookForFiles(pool, id, { stopped: () => stopping });
        failed.delete(id);
      } catch (error) {
        failed.set(id, now() + RETRY_MS);
        log(`looking for the files pages share failed in workspace ${id}: ${error instanceof Error ? error.name : "unknown error"}`);
      } finally {
        if (!done) await pool.query("UPDATE app.file_look SET due_at = now() WHERE workspace_id = $1 AND due_at = $2", [id, until]);
      }
    }
  };
  // While the database is away every try fails: the same words are said once a minute.
  let said: { message: string; at: number } | null = null;
  const complain = (error: unknown) => {
    const message = `looking for the files pages share failed: ${error instanceof Error ? error.name : "unknown error"}`;
    if (said?.message === message && now() < said.at + RETRY_MS) return;
    said = { message, at: now() };
    log(message);
  };
  const start = (work: () => Promise<unknown>) => {
    running ??= work()
      .then(() => {
        said = null;
      }, complain)
      .finally(() => {
        running = null;
      });
  };
  // Rows of workspaces purged since: their pages' deletion asked for a look at them.
  start(() => pool.query("DELETE FROM app.file_look f WHERE NOT EXISTS (SELECT 1 FROM app.workspace w WHERE w.id = f.workspace_id)").then(run));
  const timer = setInterval(() => start(run), everyMs);
  timer.unref();
  return {
    stop: async () => {
      stopping = true;
      clearInterval(timer);
      await running;
    },
  };
}

/** Who is asking to read: a signed-in person, or a read-only link's viewer. */
export type Reader = { kind: "user"; userId: string } | { kind: "link"; linkId: string };

/** SQL: whether page `id` was saved since the workspace's last look began. */
const savedSince = (id: string) =>
  `(EXISTS (SELECT 1 FROM page_bodies.page_body b WHERE b.page_id = ${id} AND b.compacted_at > f.looked_at - interval '${SAVED_LATE}')
    OR EXISTS (SELECT 1 FROM page_bodies.page_update u WHERE u.page_id = ${id} AND u.created_at > f.looked_at - interval '${SAVED_LATE}'))`;

/**
 * Whether the reader may open a page that shows a file. The last look says which pages to ask about; one saved since is
 * read again, so a file taken off a page stops opening for that page's readers at once.
 */
export async function mayOpenAPageShowing(pool: pg.Pool, reader: Reader, workspaceId: string, fileId: string): Promise<boolean> {
  const root = reader.kind === "link" ? await workingLink(pool, reader.linkId, workspaceId) : null;
  if (reader.kind === "link" && root === null) return false;
  const { rows } =
    reader.kind === "user"
      ? await pool.query<{ id: string; saved: boolean }>(
          `SELECT s.page_id AS id, ${savedSince("s.page_id")} AS saved FROM app.attachment_shown s JOIN app.file_look f ON f.workspace_id = $1
            WHERE s.attachment_id = $3 AND s.page_id IN (${READABLE_PAGES_SQL}) ORDER BY saved, s.page_id`,
          [workspaceId, reader.userId, fileId],
        )
      : // The pages a link could open are the one it's to and those under it.
        await pool.query<{ id: string; saved: boolean }>(
          `WITH RECURSIVE up (start, id) AS (
             SELECT s.page_id, s.page_id FROM app.attachment_shown s JOIN app.page p ON p.id = s.page_id WHERE s.attachment_id = $1 AND p.trashed_at IS NULL
             UNION SELECT up.start, p.parent_id FROM up JOIN app.page p ON p.id = up.id WHERE p.parent_id IS NOT NULL AND up.id <> $2
           )
           SELECT up.start AS id, ${savedSince("up.start")} AS saved FROM up JOIN app.file_look f ON f.workspace_id = $3 WHERE up.id = $2 ORDER BY saved, up.start`,
          [fileId, root, workspaceId],
        );
  const find = idFinder([fileId]);
  for (const { id, saved } of rows) {
    if (saved) {
      const page = (await pool.query<PageRow>(PAGE, [id])).rows[0];
      if (page === undefined || filesNamed({ ...page, unkept: false }, find).size === 0) continue;
    }
    if (reader.kind === "user" || (await loadLinkAccess(pool, reader.linkId, id)).level !== "none") return true;
  }
  return false;
}

/** The page a link of the workspace is to, while the link opens it: not once it, its maker or the page is gone, or links are off. */
async function workingLink(pool: pg.Pool, linkId: string, workspaceId: string): Promise<string | null> {
  const root = await linkedPage(pool, linkId, workspaceId);
  return root !== null && (await loadLinkAccess(pool, linkId, root)).level !== "none" ? root : null;
}

const VERSION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Whether a version in page history shows a file, and the person may see that version: those who can edit its page may. */
export async function maySeeVersionShowing(pool: pg.Pool, reader: Reader, workspaceId: string, fileId: string, versionId: string): Promise<boolean> {
  if (reader.kind !== "user" || !VERSION_ID.test(versionId)) return false;
  const { rows } = await pool.query<{ page_id: string }>("SELECT h.page_id FROM page_bodies.page_history h JOIN app.page p ON p.id = h.page_id WHERE h.id = $1 AND p.workspace_id = $2", [versionId, workspaceId]);
  const pageId = rows[0]?.page_id;
  if (pageId === undefined || (await loadPageAccess(pool, reader.userId, pageId)) !== "edit") return false;
  // As the history screen reads it: one older than the plan keeps shows nothing, though it isn't deleted yet.
  const version = await readVersion(pool, pageId, versionId);
  return version !== null && Buffer.from(version.snapshot).includes(fileId);
}

/**
 * Whether a file whose own page is in the trash or gone may yet turn out to be on a page the reader can open: a look at
 * the workspace is due, or a page was saved since the last one, and may hold a copy made meanwhile: then a look is
 * asked for here. Otherwise the last look's answer stands.
 * Someone who isn't in the workspace, or whose link no longer works, is never told to wait.
 */
export async function lookIsDue(pool: pg.Pool, reader: Reader, workspaceId: string): Promise<boolean> {
  const here =
    reader.kind === "user"
      ? (await pool.query("SELECT 1 FROM app.workspace_member WHERE workspace_id = $1 AND user_id = $2 AND removed_at IS NULL", [workspaceId, reader.userId])).rowCount === 1
      : (await workingLink(pool, reader.linkId, workspaceId)) !== null;
  if (!here) return false;
  const { rows } = await pool.query<{ asked: boolean; looked: boolean; saved: boolean }>(
    `SELECT f.asked IS NOT NULL AS asked, f.looked_at IS NOT NULL AS looked,
            EXISTS (SELECT 1 FROM app.page p WHERE p.workspace_id = f.workspace_id AND ${savedSince("p.id")}) AS saved
       FROM app.file_look f WHERE f.workspace_id = $1`,
    [workspaceId],
  );
  const last = rows[0];
  if (last?.asked === true) return true;
  if (last?.looked === true && !last.saved) return false;
  if (last === undefined) await pool.query("SELECT app.ask_file_look($1)", [workspaceId]);
  // Whatever holds the row is asking for a look itself: a page being deleted may hold it for long, and no reader waits for that.
  else
    await pool.query(
      `WITH free AS MATERIALIZED (SELECT looked_at FROM app.file_look WHERE workspace_id = $1 FOR UPDATE SKIP LOCKED)
       SELECT app.ask_file_look($1, GREATEST(now(), looked_at + interval '${ASK_EVERY}')) FROM free`,
      [workspaceId],
    );
  return true;
}
