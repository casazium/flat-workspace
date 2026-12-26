import { testDatabase, type TestDatabase } from "@workspace/db/testing";
import { encodeDoc, jsonToYDoc } from "@workspace/editor";
import { WORD_RULES } from "@workspace/search";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fold, FOLD_EVERY_MS, indexDue, LEASE_S, markOldRules, readClaimed, readPage, spreadDatabases, startIndexer, storeText, takeTurns, teamsDue } from "./indexer.ts";

/**
 * Search's worker (M1b PR 2, decision 0073): pages are read as they fall due, changes before catch-ups, and old text
 * never replaces new, with two workers at once and pages deleted under them.
 */
let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const run = () => indexDue({ pool: db.pool, pauseMs: 0 });

beforeAll(async () => {
  db = await testDatabase();
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two'), ('w3', 'Three')");
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.page");
  await q("DELETE FROM app.page_text_changed");
  await q("DELETE FROM app.page_text_due");
  await q("DELETE FROM app.database_text_due");
});

const body = (...lines: string[]) => Buffer.from(encodeDoc(jsonToYDoc({ type: "doc", content: lines.map((l, i) => ({ type: "paragraph", attrs: { id: `b${i}` }, content: [{ type: "text", text: l }] })) })));
async function makePage(id: string, title: string, ...lines: string[]) {
  await q("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ($1, 'w1', 'a', $2)", [id, title]);
  if (lines.length > 0) await q("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2)", [id, body(...lines)]);
}
/** Pages of a team due already, `from` seconds ago and later, the first longest: as an import leaves them, or a catch-up. */
async function backlog(team: string, count: number, { from = 3600, fresh = true } = {}) {
  await q("INSERT INTO app.page (id, workspace_id, sort_key, title) SELECT $1 || '-' || n, $1, 'a', 'Imported ' || n FROM generate_series(1, $2::int) n", [team, count]);
  await fold(db.pool);
  await q("UPDATE app.page_text_due SET fresh = $2, due_at = now() - make_interval(secs => $3 - split_part(page_id, '-', 2)::int * 0.01) WHERE workspace_id = $1", [team, fresh, from]);
}
/** The next `count` pages the worker takes, by id. */
async function taken(next: ReturnType<typeof takeTurns>, count: number) {
  const ids: Array<string | null> = [];
  for (let i = 0; i < count; i++) ids.push((await next())?.page_id ?? null);
  return ids;
}
/** Everything changed so far due now, as if its 2 seconds had passed. */
const dueNow = async () => {
  await fold(db.pool);
  await q("UPDATE app.page_text_due SET due_at = now() - interval '1 second'");
};
/** Whether the stored words of a page are found by a prefix. */
const finds = async (page: string, word: string) => (await q("SELECT words @@ ($2 || ':*')::tsquery AS yes FROM app.page_words WHERE page_id = $1", [page, word])).rows[0]?.yes === true;
const stored = async (page: string) => (await q("SELECT blocks, cells, stamp::text, rules FROM app.page_text WHERE page_id = $1", [page])).rows[0];
const dueIds = async () => (await fold(db.pool), await q("SELECT page_id FROM app.page_text_due ORDER BY page_id")).rows.map((r: { page_id: string }) => r.page_id);

describe("positive", () => {
  it("reads a page's title and body once it is due, and drops it from the list", async () => {
    await makePage("p1", "Quarterly plan", "Budget review", "Hiring notes");
    expect((await run()).read).toBe(0);
    await dueNow();
    expect(await run()).toEqual({ read: 1, failed: 0 });
    expect(await finds("p1", "quarter")).toBe(true);
    expect(await finds("p1", "hiring")).toBe(true);
    expect(await finds("p1", "nothing")).toBe(false);
    expect((await stored("p1")).blocks).toEqual([
      ["b0", "Budget review"],
      ["b1", "Hiring notes"],
    ]);
    expect((await stored("p1")).rules).toBe(WORD_RULES);
    expect(await dueIds()).toEqual([]);
  });

  it("reads a row's text and web-address cells, and again when a property changes type", async () => {
    await q("INSERT INTO app.page (id, workspace_id, sort_key, kind) VALUES ('db', 'w1', 'a', 'database')");
    await q("INSERT INTO app.page (id, workspace_id, sort_key, kind, parent_id, title) VALUES ('r1', 'w1', 'a', 'row', 'db', 'First row')");
    await q(`INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES
      ('t', 'db', 'w1', 'workspace', 'a', '{"id":"t","name":"Notes","type":"text","deletedAt":null}'),
      ('n', 'db', 'w1', 'workspace', 'b', '{"id":"n","name":"Code","type":"number","deletedAt":null}')`);
    await q(`INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) VALUES ('r1', 'db', 'w1', 'workspace', '{"t":"Waiting on legal","n":"4711"}')`);
    await dueNow();
    await run();
    expect(await finds("r1", "legal")).toBe(true);
    expect(await finds("r1", "4711")).toBe(false);
    expect((await stored("r1")).cells).toEqual([["t", "Waiting on legal"]]);
    // The number becomes text: its database is spread over its rows, which are read again.
    await q(`UPDATE app.database_property SET property = '{"id":"n","name":"Code","type":"text","deletedAt":null}' WHERE id = 'n'`);
    expect(await fold(db.pool)).toBe(0);
    expect(await spreadDatabases(db.pool)).toBe(1);
    await run();
    expect(await finds("r1", "4711")).toBe(true);
  });

  it("reads pages changed by someone before pages waiting for a catch-up", async () => {
    await makePage("old", "Old");
    await makePage("new", "New");
    await fold(db.pool);
    await q("UPDATE app.page_text_due SET fresh = false, due_at = now() - interval '1 hour' WHERE page_id = 'old'");
    await dueNow();
    await q("UPDATE app.page_text_due SET due_at = now() - interval '1 hour' WHERE page_id = 'old'");
    expect((await takeTurns(db.pool)())?.page_id).toBe("new");
    expect((await takeTurns(db.pool)())?.page_id).toBe("old");
    expect(await takeTurns(db.pool)()).toBeNull();
  });

  it("makes pages read with other word rules due for a catch-up, once", async () => {
    await makePage("p1", "Plan");
    await dueNow();
    await run();
    expect(await markOldRules(db.pool, WORD_RULES + 1)).toBe(1);
    expect(await markOldRules(db.pool, WORD_RULES + 1)).toBe(0);
    expect(await dueIds()).toEqual(["p1"]);
    expect((await q("SELECT fresh FROM app.page_text_due")).rows[0].fresh).toBe(false);
  });

  it("folds changes made during a long catch-up, so they don't wait for it to end", async () => {
    for (let i = 0; i < 60; i++) await makePage(`c${i}`, `Catch-up ${i}`);
    await makePage("typed", "Typed");
    await fold(db.pool);
    await q("UPDATE app.page_text_due SET fresh = false, due_at = now() - interval '1 second'");
    // Not due during the run, however slow it is: only its stamp says whether its change was folded.
    await q("UPDATE app.page_text_due SET fresh = true, due_at = now() + interval '1 hour' WHERE page_id = 'typed'");
    const before = BigInt((await q("SELECT stamp FROM app.page_text_due WHERE page_id = 'typed'")).rows[0].stamp);
    const pause = Math.ceil((FOLD_EVERY_MS * 1.5) / 60);
    const running = indexDue({ pool: db.pool, pauseMs: pause });
    await new Promise((done) => setTimeout(done, 100));
    await q("UPDATE app.page SET title = 'Typed again' WHERE id = 'typed'");
    // Folding makes it due 2 seconds after its change: on a slow machine the run reads it too.
    expect((await running).read).toBeGreaterThanOrEqual(60);
    // Folded during the run, without a fold of the test's own: due again with a newer stamp, or read already.
    expect((await q("SELECT count(*)::int AS n FROM app.page_text_changed")).rows[0].n).toBe(0);
    const left = (await q("SELECT stamp FROM app.page_text_due WHERE page_id = 'typed'")).rows[0];
    expect(left === undefined ? await finds("typed", "again") : BigInt(left.stamp) > before).toBe(true);
  });

  it("folds a backlog a batch at a time until it is all due", async () => {
    for (let i = 0; i < 5; i++) await makePage(`b${i}`, `Backlog ${i}`);
    expect(await fold(db.pool, 2)).toBe(5);
    expect((await q("SELECT count(*)::int AS n FROM app.page_text_changed")).rows[0].n).toBe(0);
    expect(await fold(db.pool, 2)).toBe(0);
  });

  it("finds a page typed after another team's import of hundreds, long before the import is read", async () => {
    await backlog("w1", 300);
    await backlog("w2", 1, { from: 1 });
    let read = 0;
    // Stops after four pages: the import alone is three hundred, all due before the typed page.
    await indexDue({ pool: db.pool, pauseMs: 0 }, () => read++ >= 4);
    expect(await finds("w2-1", "imported")).toBe(true);
    expect((await q("SELECT count(*)::int AS n FROM app.page_text_due WHERE workspace_id = 'w1'")).rows[0].n).toBe(297);
    // And nothing of the import is lost.
    expect(await run()).toEqual({ read: 297, failed: 0 });
    expect(await dueIds()).toEqual([]);
  });

  it("gives each team a page in turn, each its longest waiting first, until none is left", async () => {
    await backlog("w1", 4);
    await backlog("w2", 2, { from: 60 });
    await backlog("w3", 1, { from: 600 });
    expect(await taken(takeTurns(db.pool), 8)).toEqual(["w1-1", "w3-1", "w2-1", "w1-2", "w2-2", "w1-3", "w1-4", null]);
  });

  it("takes turns in catch-ups too, and still reads every change first", async () => {
    await backlog("w1", 3, { fresh: false });
    await backlog("w2", 1, { from: 60, fresh: false });
    await backlog("w3", 2, { from: 1 });
    expect(await taken(takeTurns(db.pool), 7)).toEqual(["w3-1", "w3-2", "w1-1", "w2-1", "w1-2", "w1-3", null]);
  });

  it("runs on its own every interval and stops when told", async () => {
    await makePage("p1", "Interval");
    await dueNow();
    const indexer = startIndexer({ pool: db.pool, pauseMs: 0 }, 20);
    for (let i = 0; i < 100 && !(await finds("p1", "interval")); i++) await new Promise((done) => setTimeout(done, 20));
    await indexer.stop();
    expect(await finds("p1", "interval")).toBe(true);
  });
});

describe("negative", () => {
  it("drops a page deleted before it is read, and stores nothing", async () => {
    await makePage("p1", "Gone");
    await dueNow();
    await q("DELETE FROM app.page WHERE id = 'p1'");
    expect(await dueIds()).toEqual(["p1"]);
    expect((await run()).read).toBe(1);
    expect(await dueIds()).toEqual([]);
    expect(await stored("p1")).toBeUndefined();
  });

  it("stores nothing for a page deleted after it was read", async () => {
    await makePage("p1", "Soon gone", "words");
    const text = (await readPage(db.pool, "p1"))!;
    await q("DELETE FROM app.page WHERE id = 'p1'");
    expect(await storeText(db.pool, "p1", "99", text)).toBe(false);
  });

  it("logs a page whose body can't be read by id alone, leaves it off the list, and goes on with the rest", async () => {
    await makePage("bad", "Bad page");
    await q("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ('bad', '\\x0102030405')");
    await makePage("good", "Good page", "fine");
    await dueNow();
    const log: string[] = [];
    expect(await indexDue({ pool: db.pool, pauseMs: 0, log: (m) => log.push(m) })).toEqual({ read: 1, failed: 1 });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatch(/^search couldn't read page bad: \w+$/);
    expect(await finds("good", "fine")).toBe(true);
    expect(await dueIds()).toEqual([]);
    // Its next change brings it back.
    await q("UPDATE app.page SET title = 'Bad page, renamed' WHERE id = 'bad'");
    expect(await dueIds()).toEqual(["bad"]);
  });

  it("never stores text read earlier over text read later", async () => {
    await makePage("p1", "First", "first words");
    const early = (await readPage(db.pool, "p1"))!;
    await q("UPDATE app.page SET title = 'Second' WHERE id = 'p1'");
    const late = (await readPage(db.pool, "p1"))!;
    expect(await storeText(db.pool, "p1", "20", late)).toBe(true);
    expect(await storeText(db.pool, "p1", "10", early)).toBe(true);
    expect(await finds("p1", "second")).toBe(true);
    expect(await finds("p1", "first")).toBe(true); // the body's
    expect((await q("SELECT words @@ 'first:A'::tsquery AS yes FROM app.page_words")).rows[0].yes).toBe(false);
    expect((await stored("p1")).stamp).toBe("20");
  });
});

describe("edge cases", () => {
  it("lets a team that changes something mid-round in at the next round, and a change in ahead of the next catch-up", async () => {
    await backlog("w1", 5);
    const next = takeTurns(db.pool);
    expect(await taken(next, 2)).toEqual(["w1-1", "w1-2"]);
    await backlog("w2", 1, { from: 1 });
    expect(await taken(next, 2)).toEqual(["w1-3", "w2-1"]);
    await q("UPDATE app.page_text_due SET fresh = false WHERE workspace_id = 'w1'");
    expect(await taken(next, 1)).toEqual(["w1-4"]);
    await backlog("w3", 1, { from: 1 });
    expect(await taken(next, 3)).toEqual(["w3-1", "w1-5", null]);
  });

  it("passes over a team whose pages other servers are reading, and one whose pages aren't due yet", async () => {
    await backlog("w1", 2);
    await backlog("w2", 1, { from: 60 });
    await backlog("w3", 1);
    await q("UPDATE app.page_text_due SET lease_until = now() + interval '1 minute' WHERE workspace_id = 'w1'");
    await q("UPDATE app.page_text_due SET due_at = now() + interval '1 minute' WHERE workspace_id = 'w3'");
    expect(await teamsDue(db.pool, true)).toEqual(["w1", "w2"]);
    expect(await taken(takeTurns(db.pool), 2)).toEqual(["w2-1", null]);
  });

  it("names no team when nothing is due, and tells changes from catch-ups", async () => {
    expect(await teamsDue(db.pool, true)).toEqual([]);
    expect(await teamsDue(db.pool, false)).toEqual([]);
    await backlog("w2", 2, { fresh: false });
    expect(await teamsDue(db.pool, true)).toEqual([]);
    expect(await teamsDue(db.pool, false)).toEqual(["w2"]);
  });

  it("reads a page made due without its team, as by a server from before the turns", async () => {
    await makePage("p1", "Orphaned", "words");
    await q("DELETE FROM app.page_text_changed");
    await q("INSERT INTO app.page_text_due (page_id, stamp, due_at, first_at, fresh) VALUES ('p1', nextval('app.page_text_stamp'), now(), now(), true)");
    expect(await run()).toEqual({ read: 1, failed: 0 });
    expect(await finds("p1", "orphan")).toBe(true);
    expect((await q("SELECT count(*)::int AS n FROM app.page_text_due")).rows[0].n).toBe(0);
  });

  it("writes the team of the pages a database's change, or new word rules, make due", async () => {
    await q("INSERT INTO app.page (id, workspace_id, sort_key, kind) VALUES ('db', 'w2', 'a', 'database')");
    await q("INSERT INTO app.page (id, workspace_id, sort_key, kind, parent_id, title) VALUES ('r1', 'w2', 'a', 'row', 'db', 'Row')");
    await dueNow();
    await run();
    await q("INSERT INTO app.database_text_due (database_id, stamp) VALUES ('db', nextval('app.page_text_stamp'))");
    expect(await spreadDatabases(db.pool)).toBe(1);
    expect(await teamsDue(db.pool, false)).toEqual(["w2"]);
    // Due already without its team, as from a server from before the turns: it's given it.
    await q("UPDATE app.page_text_due SET workspace_id = ''");
    await q("INSERT INTO app.database_text_due (database_id, stamp) VALUES ('db', nextval('app.page_text_stamp'))");
    await spreadDatabases(db.pool);
    expect(await teamsDue(db.pool, false)).toEqual(["w2"]);
    await q("DELETE FROM app.page_text_due");
    expect(await markOldRules(db.pool, WORD_RULES + 1)).toBe(2);
    expect(await teamsDue(db.pool, false)).toEqual(["w2"]);
  });

  it("logs a page whose text Postgres won't store by id alone, leaves it off the list, and goes on", async () => {
    await makePage("odd", "Odd page", "words");
    await makePage("good", "Good page", "fine");
    await dueNow();
    const refusing = {
      query: (sql: string, values?: unknown[]) =>
        sql.includes("INSERT INTO app.page_text") && (values as string[])[0] === "odd" ? Promise.reject(Object.assign(new Error("bad json"), { code: "22P05" })) : db.pool.query(sql, values),
    } as unknown as pg.Pool;
    const log: string[] = [];
    expect(await indexDue({ pool: refusing, pauseMs: 0, log: (m) => log.push(m) })).toEqual({ read: 1, failed: 1 });
    expect(log).toEqual(["search couldn't store page odd: Error"]);
    expect(await finds("good", "fine")).toBe(true);
    expect(await stored("odd")).toBeUndefined();
    expect(await dueIds()).toEqual([]);
  });

  it("keeps a page changed while it was read on the list, due 2 seconds on at the soonest", async () => {
    await makePage("p1", "Before");
    await dueNow();
    const claimed = (await takeTurns(db.pool)())!;
    await q("UPDATE app.page SET title = 'After' WHERE id = 'p1'");
    await readClaimed(db.pool, claimed);
    // The change was written down while the page was read: the next fold makes it due again.
    expect(await fold(db.pool)).toBe(1);
    const { rows } = await q("SELECT lease_until, extract(epoch FROM due_at - clock_timestamp()) AS wait, extract(epoch FROM clock_timestamp() - first_at) AS since FROM app.page_text_due");
    expect(rows[0].lease_until).toBeNull();
    expect(Number(rows[0].wait)).toBeGreaterThan(1.5);
    expect(Number(rows[0].since)).toBeLessThan(1);
    await dueNow();
    await run();
    expect(await finds("p1", "after")).toBe(true);
    expect(await dueIds()).toEqual([]);
  });

  it("doesn't give a leased page to anyone else until its lease ends", async () => {
    await makePage("p1", "Leased");
    await dueNow();
    expect((await takeTurns(db.pool)())?.page_id).toBe("p1");
    expect(await takeTurns(db.pool)()).toBeNull();
    await q("UPDATE app.page_text_due SET lease_until = now() - interval '1 second'");
    expect((await takeTurns(db.pool)())?.page_id).toBe("p1");
    const { rows } = await q("SELECT extract(epoch FROM lease_until - clock_timestamp()) AS left FROM app.page_text_due");
    expect(Number(rows[0].left)).toBeGreaterThan(LEASE_S - 5);
  });

  it("reads every page once with two workers at once", async () => {
    for (let i = 0; i < 40; i++) await makePage(`p${i}`, `Page number${i}`, `body${i}`);
    await dueNow();
    const other = new pg.Pool({ connectionString: db.url, max: 2 });
    try {
      const [a, b] = await Promise.all([run(), indexDue({ pool: other, pauseMs: 0 })]);
      expect(a.read + b.read).toBe(40);
      expect(a.read).toBeGreaterThan(0);
      expect(b.read).toBeGreaterThan(0);
    } finally {
      await other.end();
    }
    expect((await q("SELECT count(*)::int AS n FROM app.page_text")).rows[0].n).toBe(40);
    expect(await dueIds()).toEqual([]);
  });

  it("lets pages be renamed, typed in and deleted while workers read them, and leaves no page unread", async () => {
    for (let i = 0; i < 30; i++) await makePage(`p${i}`, `Page ${i}`, `text ${i}`);
    await dueNow();
    const other = new pg.Pool({ connectionString: db.url, max: 2 });
    try {
      const changes = (async () => {
        for (let i = 0; i < 30; i++) {
          if (i % 3 === 0) await q("DELETE FROM app.page WHERE id = $1", [`p${i}`]);
          else if (i % 3 === 1) await q("UPDATE app.page SET title = $2 WHERE id = $1", [`p${i}`, `Renamed ${i}`]);
          else await q("INSERT INTO page_bodies.page_update (page_id, update) VALUES ($1, $2)", [`p${i}`, Buffer.from(encodeDoc(jsonToYDoc({ type: "doc", content: [{ type: "paragraph" }] })))]);
        }
      })();
      await Promise.all([run(), indexDue({ pool: other, pauseMs: 0 }), changes]);
    } finally {
      await other.end();
    }
    await dueNow();
    await run();
    expect(await dueIds()).toEqual([]);
    const left = (await q("SELECT p.id, t.page_id IS NOT NULL AS stored FROM app.page p LEFT JOIN app.page_text t ON t.page_id = p.id")).rows;
    expect(left).toHaveLength(20);
    expect(left.every((r: { stored: boolean }) => r.stored)).toBe(true);
    for (let i = 1; i < 30; i += 3) expect(await finds(`p${i}`, "renamed")).toBe(true);
  });

  it("leaves a page that isn't due yet alone", async () => {
    await makePage("p1", "Later");
    expect(await fold(db.pool)).toBe(1);
    expect(await takeTurns(db.pool)()).toBeNull();
    expect(await spreadDatabases(db.pool)).toBe(0);
  });

  it("logs a run that fails and keeps going on the next interval", async () => {
    const broken = new pg.Pool({ connectionString: "postgres://nobody:nothing@127.0.0.1:1/none", connectionTimeoutMillis: 200 });
    const log: string[] = [];
    const indexer = startIndexer({ pool: broken, pauseMs: 0, log: (m) => log.push(m) }, 20);
    for (let i = 0; i < 100 && log.length < 2; i++) await new Promise((done) => setTimeout(done, 20));
    await indexer.stop();
    await broken.end();
    expect(log.length).toBeGreaterThanOrEqual(2);
    expect(log[0]).toMatch(/^search's index failed: /);
  });
});
