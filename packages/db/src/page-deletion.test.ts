import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/** Migration 0057 (decision 0164): who deleted which page for good, and indexes for deleting pages. */
let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const record = (workspace: string | null, user: string | null, pages: number | null = 1) => q("INSERT INTO app.page_deletion (workspace_id, user_id, page_id, pages) VALUES ($1, $2, 'p_gone', $3)", [workspace, user, pages]);
const kept = async () => (await q("SELECT workspace_id, user_id, page_id, pages FROM app.page_deletion ORDER BY id")).rows;
beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
  await migrate(db.pool, readMigrations().filter((m) => m.id < "0057"));
  await q("INSERT INTO app.workspace (id, name) VALUES ('w', 'W'), ('w2', 'W2')");
  await q("INSERT INTO app.page (id, workspace_id, title, sort_key, trashed_at) VALUES ('p_old', 'w', 'Old', 'a', now())");
  await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u', 'u', 'u@example.test', true)`);
  const preview = { databases: [{ name: "Salaries", columns: [{ samples: ["90000"] }] }] };
  for (const [name, state, kept] of [["ended", "done", preview], ["whole", "failed", { ...preview, export: { notes: 1 } }], ["ready", "ready", preview], ["unread", "cancelled", null]]) {
    await q("INSERT INTO app.import_job (id, workspace_id, created_by, state, preview, source_key, destination) VALUES ($1, 'w', 'u', $2, $3, 'x', 'top')", [`j_${String(name).padEnd(20, "0")}`, state, kept]);
  }
  expect(await migrate(db.pool, readMigrations().filter((m) => m.id < "0058"))).toEqual(["0057_delete_for_good"]);
});
afterAll(() => db.drop());

describe("positive", () => {
  it("keeps a deletion without its person once their account goes, and not without its workspace", async () => {
    await record("w", "u", 3);
    await record("w2", "u");
    await q(`DELETE FROM auth."user" WHERE id = 'u'`);
    await q("DELETE FROM app.workspace WHERE id = 'w2'");
    expect(await kept()).toEqual([{ workspace_id: "w", user_id: null, page_id: "p_gone", pages: 3 }]);
    await q("DELETE FROM app.page_deletion");
  });

  it("finds a page's children, links from a row and imports into a page through an index", async () => {
    const defs = (await q("SELECT indexdef FROM pg_indexes WHERE schemaname = 'app'")).rows.map((r: { indexdef: string }) => r.indexdef);
    for (const wanted of [/ON app\.relation_edge .*\(from_row\)$/, /ON app\.page .*\(parent_id, id\)/, /ON app\.import_job .*\(parent_id\)/]) expect(defs.filter((d) => wanted.test(d)), String(wanted)).toHaveLength(1);
  });
});

describe("negative", () => {
  it("drops what ended imports read, names and cells, but not whether one was a whole export, nor from one waiting to start", async () => {
    const { rows } = await q("SELECT rtrim(id, '0') AS id, preview FROM app.import_job ORDER BY id");
    expect(Object.fromEntries(rows.map((r) => [r.id, r.preview]))).toEqual({ j_ended: null, j_unread: null, j_whole: { export: { notes: 1 } }, j_ready: { databases: [{ name: "Salaries", columns: [{ samples: ["90000"] }] }] } });
  });

  it("refuses a deletion of no pages, and one with no workspace, or a workspace that isn't there", async () => {
    await expect(record("w", null, 0)).rejects.toMatchObject({ code: "23514" });
    await expect(record("w", null, null)).rejects.toMatchObject({ code: "23502" });
    await expect(record(null, null)).rejects.toMatchObject({ code: "23502" });
    await expect(record("nope", null)).rejects.toMatchObject({ code: "23503" });
    expect(await kept()).toEqual([]);
  });

  it("isn't sent to devices", async () => {
    expect((await q("SELECT 1 FROM pg_publication_tables WHERE tablename = 'page_deletion'")).rows).toEqual([]);
  });
});

describe("edge cases", () => {
  it("doesn't make writing a big table's rows read the whole table for each, when Postgres last counted it small", async () => {
    const ROWS = 2_000;
    const c = await db.pool.connect();
    const fill = async (name: string, rows: number) => {
      await c.query("INSERT INTO app.page (id, workspace_id, title, sort_key, kind) VALUES ($1, 'w', 'T', 'a', 'database')", [name]);
      await c.query("INSERT INTO app.page (id, workspace_id, title, sort_key, kind, parent_id) SELECT $1 || '_' || i, 'w', 'R', 'a', 'row', $1 FROM generate_series(1, $2::int) i", [name, rows]);
      await c.query("INSERT INTO app.row_values (id, database_id, workspace_id, cells) SELECT $1 || '_' || i, $1, 'w', '{}' FROM generate_series(1, $2::int) i", [name, rows]);
    };
    try {
      await c.query("BEGIN");
      for (let i = 0; i < 8; i++) await fill(`small${i}`, 3);
      await c.query("ANALYZE app.page");
      const read = async () => Number((await c.query("SELECT sum(pg_stat_get_xact_tuples_returned(indexrelid)) AS n FROM pg_index WHERE indrelid = 'app.page'::regclass")).rows[0].n);
      const before = await read();
      await fill("big", ROWS);
      // A few for each row. With an index on the parent alone it was half the table for each: millions.
      expect(await read() - before).toBeLessThan(ROWS * 20);
      expect(await read() - before).toBeGreaterThan(ROWS);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });

  it("leaves what was in the trash before it there, and records nothing about it", async () => {
    expect((await q("SELECT id, trashed_at IS NOT NULL AS trashed FROM app.page")).rows).toEqual([{ id: "p_old", trashed: true }]);
    expect(await kept()).toEqual([]);
  });
});
