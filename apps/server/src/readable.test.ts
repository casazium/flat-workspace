import { testDatabase, type TestDatabase } from "@workspace/db/testing";
import type pg from "pg";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callerOf, getRows, listPages, pagesNamed, summarizeRows, type Caller } from "./agent/tools.ts";
import { takeSnapshot } from "./exports/snapshot.ts";
import { search } from "./search/route.ts";

/**
 * What reads every page a person may, right after a big import (decision 0168). Postgres plans by what it last counted
 * in a table, and counts again a minute or so after a big change. Until then it takes 20,000 new rows for a few, and a
 * plan that compares each with each looks cheap to it. Here it never counts again.
 */
const ROWS = 20_000;
/**
 * With such a plan they give up, or take 20 to 47 seconds on a fast computer; without one, 0.4 at most there, and up to
 * 4.4 on a busy CI machine. So the limit stands between the two: nearer the quick ones, it fails for the machine's load.
 */
const QUICK_MS = 10_000;
let db: TestDatabase;
let pool: pg.Pool;
let dir: string;
let ann: Caller;
let gus: Caller;
beforeAll(async () => {
  db = await testDatabase();
  pool = db.pool;
  dir = await mkdtemp(join(tmpdir(), "readable-"));
  for (const table of ["page", "row_values", "page_text", "page_words", "page_text_due", "workspace_member", "page_share", "guest_page"]) await pool.query(`ALTER TABLE app.${table} SET (autovacuum_enabled = false)`);
  await workspace("small", 3);
  await pool.query("ANALYZE");
  await workspace("big", ROWS);
  ann = await callerOf(pool, { userId: "ann_big", workspaceId: "big", level: "read", agent: { via: "chat", key: "c" }, privateAllowed: true });
  gus = await callerOf(pool, { userId: "gus_big", workspaceId: "big", level: "read", agent: { via: "chat", key: "c" }, privateAllowed: true });
}, 90_000);
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
  await db.drop();
});

/** A workspace of `n` rows in one database, and as many pages under one page: with an owner, and a guest of the database. */
async function workspace(ws: string, n: number): Promise<void> {
  const q = (sql: string, ...values: unknown[]) => pool.query(sql, values);
  await q("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", ws);
  for (const [who, role] of [["ann", "owner"], ["gus", "guest"], ["mel", "member"]]) {
    await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, `${who}_${ws}`);
    await q("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", ws, `${who}_${ws}`, role);
  }
  await q("INSERT INTO app.page (id, workspace_id, title, sort_key, kind) VALUES ($1 || '_db', $1, 'Customers', 'a', 'database'), ($1 || '_top', $1, 'Everything', 'b', 'page'), ($1 || '_gone', $1, 'Thrown away', 'c', 'page')", ws);
  await q("UPDATE app.page SET trashed_at = now() WHERE id = $1 || '_gone'", ws);
  await q("INSERT INTO app.page (id, workspace_id, title, sort_key, kind, scope, owner_id) VALUES ($1 || '_mine', $1, 'Launch secrets', 'd', 'page', 'private', 'mel_' || $1)", ws);
  await q("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ($1 || '_x', $1 || '_db', $1, 'workspace', 'a', $2)", ws, JSON.stringify({ id: `${ws}_x`, name: "Income", type: "number", format: "plain", version: 0, deletedAt: null }));
  await q("INSERT INTO app.page (id, workspace_id, title, sort_key, kind, parent_id) SELECT $1 || '_r' || lpad(i::text, 6, '0'), $1, 'Row ' || i, lpad(i::text, 6, '0'), 'row', $1 || '_db' FROM generate_series(1, $2::int) i", ws, n);
  await q("INSERT INTO app.page (id, workspace_id, title, sort_key, kind, parent_id) SELECT $1 || '_p' || lpad(i::text, 6, '0'), $1, 'Page ' || i, lpad(i::text, 6, '0'), 'page', $1 || '_top' FROM generate_series(1, $2::int) i", ws, n);
  await q("INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) SELECT $1 || '_r' || lpad(i::text, 6, '0'), $1 || '_db', $1, 'workspace', jsonb_build_object($1 || '_x', i) FROM generate_series(1, $2::int) i", ws, n);
  await q("INSERT INTO app.page_text (page_id, workspace_id, rules, stamp) SELECT id, workspace_id, 1, 1 FROM app.page WHERE workspace_id = $1 ON CONFLICT DO NOTHING", ws);
  await q("INSERT INTO app.page_words (page_id, workspace_id, words) SELECT id, workspace_id, to_tsvector('simple', title) FROM app.page WHERE workspace_id = $1 ON CONFLICT DO NOTHING", ws);
  await q("INSERT INTO app.guest_page (id, workspace_id, user_id, page_id, level, title, sort_key) VALUES ('gus_' || $1 || ':' || $1 || '_db', $1, 'gus_' || $1, $1 || '_db', 'view', 'Customers', 'a')", ws);
  await q("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1 || '_db', 'gus_' || $1, 'view')", ws);
  await q("DELETE FROM app.page_text_due");
}

const deps = () => ({ pool, bodies: undefined });
/** What `run` finds, which it must in good time. */
async function quick<T>(run: () => Promise<T>): Promise<T> {
  const from = performance.now();
  const found = await run();
  expect(performance.now() - from).toBeLessThan(QUICK_MS);
  return found;
}
const refused = (code: string) => expect.objectContaining({ code });

describe("positive", () => {
  it("adds up every row", async () => {
    expect((await quick(() => summarizeRows(deps(), ann, { databaseId: "big_db", property: "Income" }))).all).toMatchObject({ rows: ROWS, filled: ROWS, sum: (ROWS * (ROWS + 1)) / 2, lowest: 1, highest: ROWS });
  });

  it("lists rows and says how many there are, to a guest of the database too", async () => {
    for (const who of [ann, gus]) {
      const { total, rows } = await quick(() => getRows(deps(), who, { databaseId: "big_db", limit: 2 }));
      expect([total, rows]).toEqual([ROWS, [{ id: "big_r000001", title: "Row 1", cells: { big_x: 1 } }, { id: "big_r000002", title: "Row 2", cells: { big_x: 2 } }]]);
    }
  });

  it("lists pages, at the top and under one", async () => {
    expect((await quick(() => listPages(deps(), ann, {}))).pages.map((p) => [p.id, p.children])).toEqual([["big_db", false], ["big_top", true]]);
    expect((await quick(() => listPages(deps(), ann, { parentId: "big_top", limit: 1 }))).pages).toEqual([{ id: "big_p000001", title: "Page 1", kind: "page", parentId: "big_top", private: false, children: false }]);
  });

  it("finds the pages a message names", async () => {
    expect((await quick(() => pagesNamed(pool, ann, "What is in Page 12 and Customers?"))).map((p) => p.id).sort()).toEqual(["big_db", "big_p000012"]);
  });

  it("searches, and says while pages wait to be read", async () => {
    const found = await quick(() => search(pool, "big", "ann_big", "page"));
    expect([found.results.length > 5, found.results.every((r) => r.title.startsWith("Page ")), found.preparing]).toEqual([true, true, false]);
    await pool.query("INSERT INTO app.page_text_due (page_id, workspace_id, stamp, due_at, first_at, fresh) SELECT id, workspace_id, 1, now(), now(), false FROM app.page WHERE workspace_id = 'big'");
    expect((await quick(() => search(pool, "big", "ann_big", "page 12"))).preparing).toBe(true);
    // Those of another workspace are none of this person's.
    expect((await quick(() => search(pool, "small", "ann_small", "page"))).preparing).toBe(false);
    await pool.query("DELETE FROM app.page_text_due");
  });

  it("exports every page and row", async () => {
    const taken = await quick(() => takeSnapshot(pool, { workspaceId: "big", userId: "ann_big", scope: "workspace" }, dir, { scanned: false, has: async () => true, room: async () => {} }));
    expect(taken.pages).toHaveLength(2 * ROWS + 2);
  });
});

describe("negative", () => {
  it("says a page has none under it when all of them are in the trash, however many", async () => {
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, kind) VALUES ('big_bin', 'big', 'Old', 'c', 'page')");
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, kind, parent_id, trashed_at) SELECT 'big_t' || i, 'big', 'Gone', 'a', 'page', 'big_bin', now() FROM generate_series(1, $1::int) i", [ROWS]);
    const listed = (await quick(() => listPages(deps(), ann, {}))).pages.map((p) => [p.id, p.children]);
    await pool.query("DELETE FROM app.page WHERE id = 'big_bin' OR parent_id = 'big_bin'");
    expect(listed).toEqual([["big_db", false], ["big_top", true], ["big_bin", false]]);
  });

  it("shows nobody another's Private page or one in the trash, in a list, by name or in a search", async () => {
    expect((await listPages(deps(), ann, {})).pages.map((p) => p.title)).not.toContain("Launch secrets");
    expect(await pagesNamed(pool, ann, "Launch secrets and Thrown away")).toEqual([]);
    for (const words of ["secrets", "thrown"]) expect((await quick(() => search(pool, "big", "ann_big", words))).results).toEqual([]);
    expect((await search(pool, "big", "mel_big", "secrets")).results.map((r) => r.pageId)).toEqual(["big_mine"]);
  });

  it("gives a guest only what is shared with them", async () => {
    expect((await listPages(deps(), gus, {})).pages.map((p) => p.id)).toEqual(["big_db"]);
    await expect(listPages(deps(), gus, { parentId: "big_top" })).rejects.toEqual(refused("not_found"));
    expect(await pagesNamed(pool, gus, "Everything in Page 12")).toEqual([]);
    expect((await quick(() => search(pool, "big", "gus_big", "page"))).results).toEqual([]);
    expect((await quick(() => search(pool, "big", "gus_big", "row 12"))).results.length).toBeGreaterThan(0);
  });

  it("gives nothing of another workspace", async () => {
    await expect(getRows(deps(), ann, { databaseId: "small_db" })).rejects.toEqual(refused("not_found"));
    expect((await search(pool, "small", "ann_big", "page")).results).toEqual([]);
  });
});

describe("edge cases", () => {
  it("finds nothing quickly, for a word no page has", async () => {
    expect(await quick(() => search(pool, "big", "ann_big", "zebra"))).toEqual({ results: [], preparing: false });
  });

  it("lists rows from the middle, and the last of them", async () => {
    const { next } = await getRows(deps(), ann, { databaseId: "big_db", limit: 2 });
    expect((await quick(() => getRows(deps(), ann, { databaseId: "big_db", limit: 1, cursor: next }))).rows.map((r) => r.id)).toEqual(["big_r000003"]);
  });

  it("leaves the connection as it was after a search", async () => {
    const client = await pool.connect();
    try {
      const only = { connect: async () => ({ query: client.query.bind(client), release: () => {} }) } as unknown as pg.Pool;
      await search(only, "big", "ann_big", "page");
      const set = async (name: string) => (await client.query(`SHOW ${name}`)).rows[0]![name];
      expect([await set("enable_nestloop"), await set("statement_timeout"), await set("jit")]).toEqual(["on", "0", (await pool.query("SHOW jit")).rows[0]!.jit]);
    } finally {
      client.release();
    }
  });
});
