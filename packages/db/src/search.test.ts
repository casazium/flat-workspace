import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0027 (M1b PR 2, decision 0073): the triggers that write down which pages search must read again. Every way
 * text changes marks the page, nothing that leaves it the same does, and no stamp is used twice.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);

beforeAll(async () => {
  db = await testDatabase();
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.page");
  await q("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('p1', 'w1', 'a', 'One'), ('p2', 'w1', 'b', 'Two')");
  await q("INSERT INTO app.page (id, workspace_id, sort_key, kind) VALUES ('db', 'w1', 'c', 'database')");
  await q("INSERT INTO app.page (id, workspace_id, sort_key, kind, parent_id) VALUES ('r1', 'w1', 'd', 'row', 'db')");
  await q("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ('p1', '\\x01')");
  await q("DELETE FROM app.page_text_due");
  await q("DELETE FROM app.database_text_due");
});

type Due = { page_id: string; stamp: string; fresh: boolean; wait_ms: number; since_first_ms: number };
const due = async (): Promise<Due[]> =>
  (
    await q(
      `SELECT page_id, stamp::text, fresh, round(extract(epoch FROM due_at - clock_timestamp()) * 1000)::int AS wait_ms,
              round(extract(epoch FROM due_at - first_at) * 1000)::int AS since_first_ms
       FROM app.page_text_due ORDER BY page_id`,
    )
  ).rows;
const dueIds = async () => (await due()).map((d) => d.page_id);
const databasesDue = async () => (await q("SELECT database_id FROM app.database_text_due ORDER BY 1")).rows.map((r: { database_id: string }) => r.database_id);
const property = (id: string, type: string, extra: object = {}) => JSON.stringify({ id, name: id, type, deletedAt: null, ...extra });

describe("positive", () => {
  it("marks a page made, renamed, typed in, its body replaced, and a row's cells changed, each due 2 seconds on", async () => {
    await q("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('new', 'w1', 'e')");
    await q("UPDATE app.page SET title = 'Renamed' WHERE id = 'p2'");
    await q("INSERT INTO page_bodies.page_update (page_id, update) VALUES ('p1', '\\x02')");
    await q("INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) VALUES ('r1', 'db', 'w1', 'workspace', '{\"a\": \"x\"}')");
    const found = await due();
    expect(found.map((d) => d.page_id)).toEqual(["new", "p1", "p2", "r1"]);
    for (const d of found) {
      expect(d.fresh).toBe(true);
      expect(d.wait_ms).toBeGreaterThan(1_000);
      expect(d.wait_ms).toBeLessThanOrEqual(2_000);
    }
    await q("DELETE FROM app.page_text_due");
    await q("UPDATE page_bodies.page_body SET snapshot = '\\x03' WHERE page_id = 'p1'");
    await q("UPDATE app.row_values SET cells = '{\"a\": \"y\"}' WHERE id = 'r1'");
    expect(await dueIds()).toEqual(["p1", "r1"]);
  });

  it("gives every change a higher stamp than the one before", async () => {
    const stamps: bigint[] = [];
    for (let i = 0; i < 5; i++) {
      await q("INSERT INTO page_bodies.page_update (page_id, update) VALUES ('p1', '\\x02')");
      stamps.push(BigInt((await due())[0]!.stamp));
    }
    for (let i = 1; i < stamps.length; i++) expect(stamps[i]! > stamps[i - 1]!).toBe(true);
  });

  it("marks a database when a property is made, deleted, restored or changes type", async () => {
    await q("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ('t', 'db', 'w1', 'workspace', 'a', $1)", [property("t", "text")]);
    expect(await databasesDue()).toEqual(["db"]);
    for (const change of [property("t", "number"), property("t", "number", { deletedAt: "2026-12-13T00:00:00.000Z" }), property("t", "number")]) {
      await q("DELETE FROM app.database_text_due");
      await q("UPDATE app.database_property SET property = $1 WHERE id = 't'", [change]);
      expect(await databasesDue()).toEqual(["db"]);
    }
    await q("DELETE FROM app.database_text_due");
    await q("DELETE FROM app.database_property WHERE id = 't'");
    expect(await databasesDue()).toEqual(["db"]);
  });

  it("makes every page due for a catch-up when a database holding pages is migrated", async () => {
    const old = await testDatabase(undefined, { migrated: false });
    try {
      await migrate(old.pool, readMigrations().filter((m) => m.id < "0027"));
      await old.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
      for (let i = 0; i < 5; i++) await old.pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ($1, 'w1', 'a', 'Old page')", [`old${i}`]);
      await old.pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ('old0', '\\x01')");
      expect(await migrate(old.pool)).toEqual(["0027_search"]);
      const { rows } = await old.pool.query<{ page_id: string; stamp: string; fresh: boolean; ready: boolean }>(
        "SELECT page_id, stamp::text, fresh, due_at <= now() AS ready FROM app.page_text_due ORDER BY page_id",
      );
      expect(rows.map((r) => r.page_id)).toEqual(["old0", "old1", "old2", "old3", "old4"]);
      expect(rows.every((r) => !r.fresh && r.ready)).toBe(true);
      expect(new Set(rows.map((r) => r.stamp)).size).toBe(5);
    } finally {
      await old.drop();
    }
  });
});

describe("negative", () => {
  it("marks nothing when a write leaves the text as it was", async () => {
    await q("INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) VALUES ('r1', 'db', 'w1', 'workspace', '{\"a\": \"x\"}')");
    await q("DELETE FROM app.page_text_due");
    // The page service writes the title with every save; the nightly upkeep writes titles and cells back unchanged.
    await q("UPDATE app.page SET title = title, updated_at = now() WHERE id = 'p1'");
    await q("UPDATE app.row_values SET cells = '{\"a\": \"x\"}' WHERE id = 'r1'");
    // Opening a page writes its holder; trashing or moving a page changes who may read it, which search checks as it runs.
    await q("UPDATE page_bodies.page_body SET holder_epoch = holder_epoch + 1, compacted_at = now() WHERE page_id = 'p1'");
    await q("UPDATE page_bodies.page_body SET snapshot = snapshot WHERE page_id = 'p1'");
    await q("UPDATE app.page SET trashed_at = now(), sort_key = 'z', icon = 'x' WHERE id = 'p2'");
    expect(await dueIds()).toEqual([]);
  });

  it("marks no database when a property is renamed or moved", async () => {
    await q("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ('t', 'db', 'w1', 'workspace', 'a', $1)", [property("t", "text")]);
    await q("DELETE FROM app.database_text_due");
    await q("UPDATE app.database_property SET property = $1, position = 'b' WHERE id = 't'", [JSON.stringify({ id: "t", name: "Renamed", type: "text", deletedAt: null })]);
    expect(await databasesDue()).toEqual([]);
  });

  it("refuses text for a page that doesn't exist, cells or blocks that aren't lists, and rules of 0", async () => {
    const put = (page: string, cells: string, blocks: string, rules: number) =>
      q("INSERT INTO app.page_text (page_id, workspace_id, cells, blocks, rules, stamp) VALUES ($1, 'w1', $2, $3, $4, 1)", [page, cells, blocks, rules]);
    await expect(put("nope", "[]", "[]", 1)).rejects.toMatchObject({ code: "23503" });
    await expect(put("p1", "{}", "[]", 1)).rejects.toMatchObject({ code: "23514" });
    await expect(put("p1", "[]", "{}", 1)).rejects.toMatchObject({ code: "23514" });
    await expect(put("p1", "[]", "[]", 0)).rejects.toMatchObject({ code: "23514" });
  });
});

describe("edge cases", () => {
  it("keeps a page typed in without a pause due at most 10 seconds after its first change", async () => {
    await q("INSERT INTO page_bodies.page_update (page_id, update) VALUES ('p1', '\\x02')");
    // Nine seconds of typing later:
    await q("UPDATE app.page_text_due SET first_at = first_at - interval '9 seconds'");
    await q("INSERT INTO page_bodies.page_update (page_id, update) VALUES ('p1', '\\x02')");
    const [d] = await due();
    expect(d!.since_first_ms).toBe(10_000);
    expect(d!.wait_ms).toBeLessThan(1_100);
  });

  it("moves a page waiting for a catch-up to the front when someone changes it", async () => {
    await q("INSERT INTO app.page_text_due (page_id, stamp, due_at, first_at, fresh) VALUES ('p1', 1, now() - interval '1 hour', now() - interval '1 hour', false)");
    await q("INSERT INTO page_bodies.page_update (page_id, update) VALUES ('p1', '\\x02')");
    const [d] = await due();
    expect(d!.fresh).toBe(true);
    expect(d!.since_first_ms).toBe(2_000);
  });

  it("leaves a deleted page's due row for the worker to drop, and takes its text with it", async () => {
    await q("INSERT INTO app.page_text (page_id, workspace_id, rules, stamp) VALUES ('p1', 'w1', 1, 1)");
    await q("INSERT INTO app.page_words (page_id, workspace_id, words) VALUES ('p1', 'w1', 'x:1A')");
    await q("INSERT INTO page_bodies.page_update (page_id, update) VALUES ('p1', '\\x02')");
    await q("DELETE FROM app.page WHERE id = 'p1'");
    expect(await dueIds()).toEqual(["p1"]);
    expect((await q("SELECT count(*)::int AS n FROM app.page_text")).rows[0].n).toBe(0);
    expect((await q("SELECT count(*)::int AS n FROM app.page_words")).rows[0].n).toBe(0);
  });

  it("lets a page be deleted while another transaction is saving to it, without either refusing", async () => {
    const saving = await db.pool.connect();
    const deleting = await db.pool.connect();
    try {
      await saving.query("BEGIN");
      await saving.query("INSERT INTO page_bodies.page_update (page_id, update) VALUES ('p1', '\\x02')");
      await deleting.query("BEGIN");
      const deleted = deleting.query("DELETE FROM app.page WHERE id = 'p1'");
      await new Promise((done) => setTimeout(done, 100));
      await saving.query("COMMIT");
      await deleted;
      await deleting.query("COMMIT");
      expect((await q("SELECT count(*)::int AS n FROM app.page WHERE id = 'p1'")).rows[0].n).toBe(0);
    } finally {
      saving.release();
      deleting.release();
    }
  });
});
