import type { Property } from "@workspace/schema";
import { WORD_RULES } from "@workspace/search";
import type pg from "pg";
import { storedBody } from "../imports/earlier.ts";
import { bodyBlocks, cellsOf, pageWords, type Block, type Cell } from "./text.ts";

/**
 * Keeping search's index (M1b PR 2; docs/design/m1b-workspace.md, "Search: the index"; decision 0073). The database
 * writes down which pages changed (migration 0027's triggers); this reads each one as it falls due and stores its text.
 *
 * - The triggers only add to a list of changes, which no save waits on. This folds that list into the pages due
 *   (`app.page_text_fold()`) before each run, and at least once a second during a long one, so a change made during a
 *   catch-up of thousands of pages is still read within seconds.
 * - A page is taken with a lease, so two servers read different pages, and one that stops mid-way leaves the page to the
 *   next once the lease ends.
 * - Old text never replaces new. The stamp is read before the page, and the text stored with it only over text with an
 *   earlier one. The due row is deleted only if its stamp is still the one read; otherwise the page is read again, no
 *   sooner than 2 seconds and no later than 10 seconds after this reading, so a page typed in all day is kept current.
 * - It never holds a page and its due row at once: storing the text (which needs the page, for its foreign key) and
 *   settling the due row are two transactions, so nothing that saves or deletes a page can wait on it in a circle.
 * - Pages changed by someone go before pages waiting for a catch-up, which are read one at a time with a pause.
 * - Teams take turns, a page each, in changes and in catch-ups alike (decision 0162): a page typed while another team's
 *   import of thousands is read waits for a page or two of each team, not for the import.
 */

/** How long a server has to read one page before another may. */
export const LEASE_S = 60;
/** The pause after each page read for a catch-up rather than a change. */
export const CATCH_UP_PAUSE_MS = 20;

export type IndexerOptions = {
  readonly pool: pg.Pool;
  /** Told of a page that couldn't be read, by id, and of a run that failed. Never told any text. */
  readonly log?: (message: string) => void;
  readonly pauseMs?: number;
};

type Claim = { page_id: string; stamp: string; fresh: boolean };

/** How often a run folds the changes written down since it started. */
export const FOLD_EVERY_MS = 1_000;

/** How many changes one fold takes, in a transaction of its own. */
export const FOLD_BATCH = 50_000;

/** Makes every page changed since the last fold due, a batch at a time; how many it made due. */
export async function fold(pool: pg.Pool, batch = FOLD_BATCH): Promise<number> {
  let pages = 0;
  for (;;) {
    const { rows } = await pool.query<{ pages: number; taken: number }>("SELECT pages, taken FROM app.page_text_fold($1)", [batch]);
    pages += rows[0]!.pages;
    if (rows[0]!.taken < batch) return pages;
  }
}

/**
 * The teams with a page due, the one that has waited longest first. It skips from each team's first entry in the index
 * to the next team's, so it costs as much as there are teams waiting, however many pages each has.
 */
export async function teamsDue(pool: pg.Pool, fresh: boolean): Promise<string[]> {
  const { rows } = await pool.query<{ workspace_id: string }>(
    `WITH RECURSIVE team AS (
       (SELECT workspace_id, due_at FROM app.page_text_due WHERE fresh = $1 ORDER BY workspace_id, due_at LIMIT 1)
       UNION ALL
       SELECT n.workspace_id, n.due_at FROM team t CROSS JOIN LATERAL (
         SELECT d.workspace_id, d.due_at FROM app.page_text_due d WHERE d.fresh = $1 AND d.workspace_id > t.workspace_id ORDER BY d.workspace_id, d.due_at LIMIT 1
       ) n
     )
     SELECT workspace_id FROM team WHERE due_at <= clock_timestamp() ORDER BY due_at, workspace_id`,
    [fresh],
  );
  return rows.map((r) => r.workspace_id);
}

/** Leases the team's page that has waited longest; null when none is due, or other servers are reading those that are. */
async function claimFrom(pool: pg.Pool, workspaceId: string, fresh: boolean): Promise<Claim | null> {
  const { rows } = await pool.query<Claim>(
    `UPDATE app.page_text_due d SET lease_until = clock_timestamp() + make_interval(secs => $1)
     WHERE d.page_id = (
       SELECT page_id FROM app.page_text_due
       WHERE fresh = $2 AND workspace_id = $3 AND due_at <= clock_timestamp() AND (lease_until IS NULL OR lease_until <= clock_timestamp())
       ORDER BY due_at LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     RETURNING d.page_id, d.stamp::text, d.fresh`,
    [LEASE_S, fresh, workspaceId],
  );
  return rows[0] ?? null;
}

/** Gives the next page to read at each call, leased, a team at a time, changes before catch-ups; null when none is due. */
export function takeTurns(pool: pg.Pool): () => Promise<Claim | null> {
  /** The teams still to have a page this round. */
  const round = { changes: [] as string[], catchUps: [] as string[] };
  const next = async (kind: "changes" | "catchUps"): Promise<Claim | null> => {
    const fresh = kind === "changes";
    // The rest of this round, then a new one, once: every team's pages may be with other servers.
    for (const again of [true, false]) {
      for (let team = round[kind].shift(); team !== undefined; team = round[kind].shift()) {
        const claimed = await claimFrom(pool, team, fresh);
        if (claimed !== null) return claimed;
      }
      if (again) round[kind] = await teamsDue(pool, fresh);
    }
    return null;
  };
  return async () => (await next("changes")) ?? (await next("catchUps"));
}

export type PageText = { workspaceId: string; title: string; cells: Cell[]; blocks: Block[] };

/** The page's text now, or null when the page is gone. Throws when its body can't be read. */
export async function readPage(pool: pg.Pool, pageId: string): Promise<PageText | null> {
  const { rows } = await pool.query<{ workspace_id: string; title: string; cells: Record<string, unknown> | null; properties: Property[] | null }>(
    `SELECT p.workspace_id, p.title, v.cells,
            CASE WHEN p.kind = 'row' THEN ARRAY(SELECT dp.property FROM app.database_property dp WHERE dp.database_id = p.parent_id ORDER BY dp.position, dp.id) END AS properties
     FROM app.page p LEFT JOIN app.row_values v ON v.id = p.id WHERE p.id = $1`,
    [pageId],
  );
  const page = rows[0];
  if (page === undefined) return null;
  const stored = await storedBody(pool, pageId);
  return {
    workspaceId: page.workspace_id,
    title: page.title,
    cells: page.properties === null || page.cells === null ? [] : cellsOf(page.properties, page.cells),
    blocks: stored === null ? [] : bodyBlocks(stored),
  };
}

/** Stores the text read at `stamp`, unless text read at a later one is stored. False when the page is gone. */
/**
 * Words as a tsvector with a weight. Postgres keeps a weight only on a word's positions, so each word is at position 1:
 * only which words a page has, and where (title, cells or body), counts. The words are packages/search's, letters,
 * digits and marks alone, and quoted as data.
 */
const weighted = (param: number, weight: "A" | "B" | "C") =>
  `COALESCE((SELECT string_agg(quote_literal(w) || ':1${weight}', ' ') FROM unnest($${param}::text[]) w), '')::tsvector`;

export async function storeText(pool: pg.Pool, pageId: string, stamp: string, text: PageText): Promise<boolean> {
  const words = pageWords(text.title, text.cells, text.blocks);
  try {
    await pool.query(
      `WITH kept AS (
         INSERT INTO app.page_text AS t (page_id, workspace_id, cells, blocks, rules, stamp, read_at)
         VALUES ($1, $2, $3, $4, $8, $9, now())
         ON CONFLICT (page_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, cells = EXCLUDED.cells, blocks = EXCLUDED.blocks,
           rules = EXCLUDED.rules, stamp = EXCLUDED.stamp, read_at = EXCLUDED.read_at
         WHERE t.stamp < EXCLUDED.stamp
         RETURNING page_id, workspace_id
       )
       INSERT INTO app.page_words AS w (page_id, workspace_id, words)
       SELECT page_id, workspace_id, ${weighted(5, "A")} || ${weighted(6, "B")} || ${weighted(7, "C")} FROM kept
       ON CONFLICT (page_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, words = EXCLUDED.words`,
      [pageId, text.workspaceId, JSON.stringify(text.cells), JSON.stringify(text.blocks), words.title, words.cells, words.body, WORD_RULES, stamp],
    );
    return true;
  } catch (error) {
    // Deleted since it was read: its text went with it.
    if ((error as { code?: string }).code === "23503") return false;
    throw error;
  }
}

/** Done with the page at `stamp`: its due row goes, unless it changed since, when it is due again. */
async function settle(pool: pg.Pool, pageId: string, stamp: string): Promise<void> {
  const gone = await pool.query("DELETE FROM app.page_text_due WHERE page_id = $1 AND stamp = $2", [pageId, stamp]);
  if (gone.rowCount !== 0) return;
  await pool.query(
    `UPDATE app.page_text_due SET lease_until = NULL,
       first_at = CASE WHEN fresh THEN clock_timestamp() ELSE first_at END,
       due_at = CASE WHEN fresh THEN GREATEST(due_at, clock_timestamp() + interval '2 seconds') ELSE due_at END
     WHERE page_id = $1`,
    [pageId],
  );
}

/** Reads one claimed page and stores its text. False when its body couldn't be read or stored: it waits for its next change. */
export async function readClaimed(pool: pg.Pool, { page_id, stamp }: Claim, log: (message: string) => void = () => {}): Promise<boolean> {
  let text: PageText | null;
  try {
    text = await readPage(pool, page_id);
  } catch (error) {
    log(`search couldn't read page ${page_id}: ${error instanceof Error ? error.name : "unknown error"}`);
    // Off the list until it changes again, as if read; the rest go on.
    await settle(pool, page_id, stamp);
    return false;
  }
  try {
    if (text !== null) await storeText(pool, page_id, stamp, text);
  } catch (error) {
    // Text Postgres won't take: logged, and off the list until the page changes, so it isn't tried every minute.
    log(`search couldn't store page ${page_id}: ${error instanceof Error ? error.name : "unknown error"}`);
    await settle(pool, page_id, stamp);
    return false;
  }
  await settle(pool, page_id, stamp);
  return true;
}

/**
 * Spreads each database whose properties changed over its rows, as catch-ups: a stamp of their own, so text read
 * before the change isn't kept, but no sooner than they were due.
 */
export async function spreadDatabases(pool: pg.Pool): Promise<number> {
  const { rows } = await pool.query<{ database_id: string; stamp: string }>("SELECT database_id, stamp::text FROM app.database_text_due ORDER BY stamp LIMIT 100");
  let spread = 0;
  for (const { database_id, stamp } of rows) {
    const marked = await pool.query(
      `INSERT INTO app.page_text_due AS d (page_id, workspace_id, stamp, due_at, first_at, fresh)
       SELECT id, workspace_id, nextval('app.page_text_stamp'), now(), now(), false FROM app.page WHERE parent_id = $1 AND kind = 'row' ORDER BY id
       ON CONFLICT (page_id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, stamp = EXCLUDED.stamp`,
      [database_id],
    );
    spread += marked.rowCount ?? 0;
    await pool.query("DELETE FROM app.database_text_due WHERE database_id = $1 AND stamp = $2", [database_id, stamp]);
  }
  return spread;
}

/** Makes every page whose text was read with other word rules due for a catch-up. Run at start. */
export async function markOldRules(pool: pg.Pool, rules = WORD_RULES): Promise<number> {
  const { rowCount } = await pool.query(
    `INSERT INTO app.page_text_due AS d (page_id, workspace_id, stamp, due_at, first_at, fresh)
     SELECT page_id, workspace_id, nextval('app.page_text_stamp'), now(), now(), false FROM app.page_text WHERE rules <> $1 ORDER BY page_id
     ON CONFLICT (page_id) DO NOTHING`,
    [rules],
  );
  return rowCount ?? 0;
}

export type IndexRun = { read: number; failed: number };

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** Reads every page that is due, until none is or `stopped` says so. */
export async function indexDue({ pool, log = () => {}, pauseMs = CATCH_UP_PAUSE_MS }: IndexerOptions, stopped: () => boolean = () => false): Promise<IndexRun> {
  const run: IndexRun = { read: 0, failed: 0 };
  await fold(pool);
  let folded = Date.now();
  await spreadDatabases(pool);
  const claim = takeTurns(pool);
  while (!stopped()) {
    if (Date.now() - folded >= FOLD_EVERY_MS) {
      await fold(pool);
      folded = Date.now();
      await spreadDatabases(pool);
    }
    const claimed = await claim();
    if (claimed === null) break;
    if (await readClaimed(pool, claimed, log)) run.read++;
    else run.failed++;
    if (!claimed.fresh && pauseMs > 0) await sleep(pauseMs);
  }
  return run;
}

/** Looks every `everyMs`, never twice at once, after marking pages read with older rules. `stop` waits for the page being read. */
export function startIndexer(options: IndexerOptions, everyMs = 1_000): { stop: () => Promise<void> } {
  let stopped = false;
  let running: Promise<void> | null = null;
  const fail = (error: unknown) => options.log?.(`search's index failed: ${error instanceof Error ? error.message : String(error)}`);
  let started: Promise<unknown> | null = markOldRules(options.pool).catch(fail);
  const look = () => {
    running ??= (started ?? Promise.resolve())
      .then(() => {
        started = null;
        return indexDue(options, () => stopped);
      })
      .then(() => {}, fail)
      .finally(() => {
        running = null;
      });
  };
  const timer = setInterval(look, everyMs);
  timer.unref();
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      await started;
      await running;
    },
  };
}
