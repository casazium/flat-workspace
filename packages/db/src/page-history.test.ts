import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDatabase } from "./testing.ts";

/**
 * Migration 0024 (M5 PR 4, decision 0068) on pages that already have versions: the tables are put back as 0023 left
 * them, inside a transaction that is rolled back, and the migration runs again over them.
 */
const db = await testDatabase();
const client = await db.pool.connect();
afterAll(async () => {
  client.release();
  await db.drop();
});
const SQL = readFileSync(new URL("../migrations/0024_page_history.sql", import.meta.url), "utf8");

beforeEach(async () => {
  await client.query("BEGIN");
  await client.query(`
    ALTER TABLE page_bodies.page_history DROP COLUMN id, DROP COLUMN kind, DROP COLUMN title, DROP COLUMN authors, ADD COLUMN repaired boolean NOT NULL DEFAULT false;
    DROP INDEX page_bodies.page_history_expiry;
    ALTER TABLE page_bodies.page_body DROP COLUMN unkept_authors, DROP COLUMN unkept_title, DROP COLUMN credited_seq;
    INSERT INTO app.workspace (id, name) VALUES ('w', 'W');
    INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('kept', 'w', 'a'), ('newer', 'w', 'b'), ('repaired', 'w', 'c'), ('bare', 'w', 'd');
    INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ('kept', '\\x01'), ('newer', '\\x02'), ('repaired', '\\x03'), ('bare', '\\x04');
    INSERT INTO page_bodies.page_history (page_id, snapshot, expires_at, repaired) VALUES
      ('kept', '\\x01', now() + interval '1 day', false), ('newer', '\\x01', now() + interval '1 day', false), ('repaired', '\\x03', now() + interval '1 day', true);`);
});
afterEach(() => client.query("ROLLBACK"));

describe("positive", () => {
  it("labels the versions there are, and gives each an id of its own", async () => {
    await client.query(SQL);
    const { rows } = await client.query<{ page_id: string; id: string; kind: string; title: string | null; authors: string[] }>("SELECT page_id, id, kind, title, authors FROM page_bodies.page_history ORDER BY page_id");
    expect(rows.map(({ id: _id, ...r }) => r)).toEqual([
      { page_id: "kept", kind: "edits", title: null, authors: [] },
      { page_id: "newer", kind: "edits", title: null, authors: [] },
      { page_id: "repaired", kind: "repair", title: null, authors: [] },
    ]);
    expect(new Set(rows.map((r) => r.id)).size).toBe(3);
  });
});

describe("negative", () => {
  it("takes no kind it doesn't know", async () => {
    await client.query(SQL);
    await expect(client.query("UPDATE page_bodies.page_history SET kind = 'named'")).rejects.toThrow(/check constraint/);
  });
});

describe("edge cases", () => {
  it("owes a version only to pages whose stored text is in none", async () => {
    await client.query(SQL);
    const { rows } = await client.query<{ page_id: string; owed: boolean }>("SELECT page_id, unkept_authors IS NOT NULL AS owed FROM page_bodies.page_body ORDER BY page_id");
    expect(rows).toEqual([
      { page_id: "bare", owed: true },
      { page_id: "kept", owed: false },
      { page_id: "newer", owed: true },
      // Only the copy from before a repair: what is stored now has never been kept.
      { page_id: "repaired", owed: true },
    ]);
  });
});
