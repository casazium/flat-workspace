import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/** Migration 0060 (decision 0198): the choices made for an import before it starts. */
let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
  await migrate(db.pool, readMigrations().filter((m) => m.id < "0060"));
  await q("INSERT INTO app.workspace (id, name) VALUES ('w', 'W')");
  await q("INSERT INTO app.import_job (id, workspace_id, destination, source_key, state, preview) VALUES ('j_0123456789abcdef', 'w', 'top', 'Export', 'ready', '{}')");
  expect(await migrate(db.pool, readMigrations().filter((m) => m.id < "0061"))).toEqual(["0060_import_drafts"]);
});
afterAll(() => db.drop());

describe("positive", () => {
  it("keeps the choices as they were saved", async () => {
    const draft = { databases: { d1: { title: null, columns: ["inferred"] } }, beside: ["Ünïcode 日本.md"] };
    await q("UPDATE app.import_job SET draft = $1", [draft]);
    expect((await q("SELECT draft FROM app.import_job")).rows).toEqual([{ draft }]);
    await q("UPDATE app.import_job SET draft = NULL");
  });
});

describe("negative", () => {
  it.each(["[]", '"all"', "3", "null"])("refuses choices that aren't an object: %s", async (draft) => {
    await expect(q("UPDATE app.import_job SET draft = $1::jsonb", [draft])).rejects.toMatchObject({ code: "23514" });
  });
});

describe("edge cases", () => {
  it("leaves an import that was waiting to be started as it was, with nothing chosen", async () => {
    expect((await q("SELECT state, preview, draft FROM app.import_job")).rows).toEqual([{ state: "ready", preview: {}, draft: null }]);
  });
});
