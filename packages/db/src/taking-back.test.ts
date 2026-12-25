import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/** Migration 0053 (decision 0154): what each import made, and which imports were taken back. */
let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
  await migrate(db.pool, readMigrations().filter((m) => m.id < "0053"));
  await q("INSERT INTO app.workspace (id, name) VALUES ('w', 'W')");
  await q("INSERT INTO app.page (id, workspace_id, title, sort_key) VALUES ('p_old', 'w', 'Old', 'a')");
  await q("INSERT INTO app.import_job (id, workspace_id, destination, source_key, state, finished_at) VALUES ('j_0123456789abcdef', 'w', 'top', 'Export', 'done', now())");
  await q("INSERT INTO app.import_item (workspace_id, source_key, path, kind, page_id, job_id, output_hash) VALUES ('w', 'Export', 'old.md', 'page', 'p_old', 'j_0123456789abcdef', 'h')");
  expect(await migrate(db.pool, readMigrations().filter((m) => m.id < "0054"))).toEqual(["0053_taking_back"]);
});
afterAll(() => db.drop());

describe("positive", () => {
  it("keeps what an import made, and deletes it with the import's record", async () => {
    await q("INSERT INTO app.import_job (id, workspace_id, destination, source_key, state) VALUES ('j_new_0123456789ab', 'w', 'top', 'Other', 'done')");
    await q("INSERT INTO app.import_made (job_id, page_id, mark) VALUES ('j_new_0123456789ab', 'p_old', 'm')");
    await q("DELETE FROM app.import_job WHERE id = 'j_new_0123456789ab'");
    expect((await q("SELECT * FROM app.import_made")).rows).toEqual([]);
  });
});

describe("negative", () => {
  it("refuses a page recorded twice for one import, one for no import, and a result that isn't an object", async () => {
    const made = (job: string) => q("INSERT INTO app.import_made (job_id, page_id, mark) VALUES ($1, 'p_twice', 'm')", [job]);
    await made("j_0123456789abcdef");
    await expect(made("j_0123456789abcdef")).rejects.toMatchObject({ code: "23505" });
    await expect(made("j_missing")).rejects.toMatchObject({ code: "23503" });
    await expect(q("UPDATE app.import_job SET taken_back = '[]'")).rejects.toMatchObject({ code: "23514" });
    await q("DELETE FROM app.import_made");
  });
});

describe("edge cases", () => {
  it("leaves imports from before as they were: nothing recorded, nothing taken back", async () => {
    expect((await q("SELECT changed_earlier, recorded, taken_back FROM app.import_job")).rows).toEqual([{ changed_earlier: false, recorded: 0, taken_back: null }]);
    expect((await q("SELECT path, taken_back_at FROM app.import_item")).rows).toEqual([{ path: "old.md", taken_back_at: null }]);
    expect((await q("SELECT 1 FROM app.import_made")).rows).toEqual([]);
  });

  it("keeps the record of a page deleted for good, which is a change to its table", async () => {
    await q("INSERT INTO app.import_made (job_id, page_id, mark) VALUES ('j_0123456789abcdef', 'p_old', 'm')");
    await q("DELETE FROM app.page WHERE id = 'p_old'");
    expect((await q("SELECT page_id FROM app.import_made")).rows).toEqual([{ page_id: "p_old" }]);
  });
});
