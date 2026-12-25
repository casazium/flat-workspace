import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/** Migration 0052 (decision 0153): the title each page was imported with, beside what was already recorded. */
let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const item = (path: string, page: string) =>
  q("INSERT INTO app.import_item (workspace_id, source_key, path, kind, page_id, job_id, output_hash) VALUES ('w', 'Export', $1, 'page', $2, 'j', 'h')", [path, page]);
beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
  await migrate(db.pool, readMigrations().filter((m) => m.id < "0052"));
  await q("INSERT INTO app.workspace (id, name) VALUES ('w', 'W')");
  for (const id of ["old", "new"]) await q("INSERT INTO app.page (id, workspace_id, title, sort_key) VALUES ($1, 'w', 'A page', 'a')", [id]);
  await item("old.md", "old");
  expect(await migrate(db.pool, readMigrations().filter((m) => m.id < "0053"))).toEqual(["0052_import_titles"]);
});
afterAll(() => db.drop());

describe("positive", () => {
  it("keeps the title a page is imported with", async () => {
    await item("new.md", "new");
    await q("UPDATE app.import_item SET title = 'Plan' WHERE path = 'new.md'");
    expect((await q("SELECT title FROM app.import_item WHERE path = 'new.md'")).rows).toEqual([{ title: "Plan" }]);
  });
});

describe("negative", () => {
  it("doesn't guess the title of a page imported before: it could have been renamed since", async () => {
    expect((await q("SELECT path, title FROM app.import_item WHERE path = 'old.md'")).rows).toEqual([{ path: "old.md", title: null }]);
  });
});

describe("edge cases", () => {
  it("takes an empty title, which isn't an unknown one", async () => {
    await q("UPDATE app.import_item SET title = '' WHERE path = 'old.md'");
    expect((await q("SELECT title FROM app.import_item WHERE path = 'old.md'")).rows).toEqual([{ title: "" }]);
  });
});
