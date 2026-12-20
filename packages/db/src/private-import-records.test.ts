import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0045 (decision 0110): records kept for Private pages move under their owner's key, and their database rows
 * follow; records of workspace pages stay where they are. Migrated up to 0044 first, with records kept the old way.
 */

const SEP = "\u001f";
let db: TestDatabase;
const all = readMigrations();
const before = all.filter((m) => m.id < "0045");

async function seed(): Promise<void> {
  const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
  await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u1', 'A', 'a@example.test', true), ('u2', 'B', 'b@example.test', true)`);
  await q("INSERT INTO app.page (id, workspace_id, sort_key, kind) VALUES ('pw', 'w1', 'a', 'page'), ('dw', 'w1', 'b', 'database')");
  await q("INSERT INTO app.page (id, workspace_id, sort_key, kind, scope, owner_id, created_by) VALUES ('pp', 'w1', 'c', 'page', 'private', 'u1', 'u1'), ('dp', 'w1', 'd', 'database', 'private', 'u1', 'u1')");
  await q("INSERT INTO app.page (id, workspace_id, sort_key, parent_id, scope, owner_id, created_by) VALUES ('rp', 'w1', 'a', 'dp', 'private', 'u1', 'u1')");
  await q("INSERT INTO app.page (id, workspace_id, sort_key, parent_id) VALUES ('rw', 'w1', 'a', 'dw')");
  const item = (key: string, path: string, kind: string, page: string) =>
    q("INSERT INTO app.import_item (workspace_id, source_key, path, kind, page_id, job_id, output_hash) VALUES ('w1', $1, $2, $3, $4, 'j_x', 'h')", [key, path, kind, page]);
  await item("Export", "Welcome.md", "page", "pw");
  await item("Export", "people.csv", "database", "dw");
  await item("Other", "Welcome.md", "page", "pp");
  await item("Other", "people.csv", "database", "dp");
  await q("INSERT INTO app.import_row (workspace_id, source_key, path, page_id, position, title, cells) VALUES ('w1', 'Other', 'people.csv', 'rp', 0, 'Ada', '{}'), ('w1', 'Export', 'people.csv', 'rw', 0, 'Zed', '{}')");
}

const items = async () => (await db.pool.query<{ source_key: string; page_id: string }>("SELECT source_key, page_id FROM app.import_item ORDER BY page_id")).rows;
const rows = async () => (await db.pool.query<{ source_key: string; page_id: string }>("SELECT source_key, page_id FROM app.import_row ORDER BY page_id")).rows;

beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
  await migrate(db.pool, before);
  await seed();
  expect(await migrate(db.pool, all)).toContain("0045_private_import_records");
});
afterAll(() => db.drop());

describe("positive", () => {
  it("moves a Private page's records, and its database's rows, under the owner's key", async () => {
    const privateKey = `Other${SEP}private${SEP}u1`;
    expect(await items()).toEqual([
      { source_key: privateKey, page_id: "dp" },
      { source_key: "Export", page_id: "dw" },
      { source_key: privateKey, page_id: "pp" },
      { source_key: "Export", page_id: "pw" },
    ]);
    expect(await rows()).toEqual([
      { source_key: privateKey, page_id: "rp" },
      { source_key: "Export", page_id: "rw" },
    ]);
  });
});

describe("negative", () => {
  it("still refuses a row whose record doesn't exist", async () => {
    await expect(
      db.pool.query("INSERT INTO app.import_row (workspace_id, source_key, path, page_id, position, title, cells) VALUES ('w1', 'Nope', 'people.csv', 'pw', 1, 'X', '{}')"),
    ).rejects.toThrow(/foreign key/);
  });
});

describe("edge cases", () => {
  it("moves rows along when a record's key changes later, and deletes them with it", async () => {
    await db.pool.query("UPDATE app.import_item SET source_key = 'Moved' WHERE page_id = 'dw'");
    expect((await rows()).find((r) => r.page_id === "rw")).toEqual({ source_key: "Moved", page_id: "rw" });
    await db.pool.query("DELETE FROM app.import_item WHERE page_id = 'dw'");
    expect((await rows()).map((r) => r.page_id)).toEqual(["rp"]);
  });

  it("leaves a key that already has the separator alone, so running it twice moves nothing twice", async () => {
    const sql = all.find((m) => m.id === "0045_private_import_records")!.sql;
    const update = sql.slice(sql.indexOf("UPDATE app.import_item"));
    await db.pool.query(update);
    expect((await items()).filter((i) => i.page_id === "pp")).toEqual([{ source_key: `Other${SEP}private${SEP}u1`, page_id: "pp" }]);
  });
});
