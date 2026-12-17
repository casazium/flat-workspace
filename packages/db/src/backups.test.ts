import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0039 (M7 PR 5, decision 0093), run over a database that already has attachments: when the sweep first found
 * a file unused, forgotten when a row uses the file again, and the backup jobs' record of their runs.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const H = (c: string) => c.repeat(64);
const unused = async () => (await q("SELECT workspace_id, content_hash FROM app.attachment_unused ORDER BY workspace_id, content_hash")).rows;

beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
  await migrate(db.pool, readMigrations().filter((m) => m.id < "0039"));
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  await q("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('p1', 'w1', 'a'), ('p2', 'w2', 'a')");
  await q("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ('a_0000000000000001', 'w1', 'p1', $1, 1, 'image/png', 'a.png')", [H("a")]);
  expect(await migrate(db.pool, readMigrations().filter((m) => m.id < "0040"))).toEqual(["0039_backups"]);
});
afterAll(() => db.drop());

describe("positive", () => {
  it("starts with nothing recorded unused and no backup run, leaving the attachments as they were", async () => {
    expect(await unused()).toEqual([]);
    expect((await q("SELECT count(*)::int AS n FROM meta.backup_run")).rows[0].n).toBe(0);
    expect((await q("SELECT content_hash FROM app.attachment")).rows).toEqual([{ content_hash: H("a") }]);
  });

  it("forgets a file recorded unused when a row comes to use it, by insert or by update, in that workspace only", async () => {
    await q("INSERT INTO app.attachment_unused (workspace_id, content_hash, since) VALUES ('w1', $1, now()), ('w2', $1, now()), ('w1', $2, now())", [H("b"), H("c")]);
    await q("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ('a_0000000000000002', 'w1', 'p1', $1, 1, 'image/png', 'b.png')", [H("b")]);
    expect(await unused()).toEqual([
      { workspace_id: "w1", content_hash: H("c") },
      { workspace_id: "w2", content_hash: H("b") },
    ]);
    await q("UPDATE app.attachment SET content_hash = $1 WHERE id = 'a_0000000000000001'", [H("c")]);
    expect(await unused()).toEqual([{ workspace_id: "w2", content_hash: H("b") }]);
  });

  it("records a backup run with its kind, how it went and when", async () => {
    await q("INSERT INTO meta.backup_run (kind, ok, started_at) VALUES ('pgbackrest_full', true, now() - interval '1 minute')");
    expect((await q("SELECT kind, ok, detail, finished_at >= started_at AS ordered FROM meta.backup_run")).rows).toEqual([{ kind: "pgbackrest_full", ok: true, detail: "", ordered: true }]);
  });
});

describe("negative", () => {
  it("refuses a hash that isn't one, a second record of one file, and an unknown kind of run", async () => {
    await expect(q("INSERT INTO app.attachment_unused (workspace_id, content_hash, since) VALUES ('w1', 'abc', now())")).rejects.toThrow(/check constraint/);
    await q("INSERT INTO app.attachment_unused (workspace_id, content_hash, since) VALUES ('w1', $1, now())", [H("d")]);
    await expect(q("INSERT INTO app.attachment_unused (workspace_id, content_hash, since) VALUES ('w1', $1, now())", [H("d")])).rejects.toThrow(/duplicate key/);
    await expect(q("INSERT INTO meta.backup_run (kind, ok, started_at) VALUES ('snapshot', true, now())")).rejects.toThrow(/check constraint/);
    await expect(q("INSERT INTO app.attachment_unused (workspace_id, content_hash) VALUES ('w1', $1)", [H("e")])).rejects.toThrow(/null value/);
  });
});

describe("edge cases", () => {
  it("records a file of a workspace that's gone, and keeps it when the workspace is deleted", async () => {
    await q("INSERT INTO app.attachment_unused (workspace_id, content_hash, since) VALUES ('w_gone', $1, now())", [H("f")]);
    await q("DELETE FROM app.workspace WHERE id = 'w2'");
    const left = (await unused()).map((r) => r.workspace_id);
    expect(left).toContain("w_gone");
    expect(left).toContain("w2");
  });

  it("leaves records alone when an attachment changes something else, and takes a detail of exactly 4,000 characters", async () => {
    // A record for a hash a row uses (only by hand): a trigger on every update would forget it here.
    await q("INSERT INTO app.attachment_unused (workspace_id, content_hash, since) VALUES ('w1', $1, now())", [H("c")]);
    await q("UPDATE app.attachment SET name = 'renamed.png' WHERE workspace_id = 'w1'");
    expect(await unused()).toContainEqual({ workspace_id: "w1", content_hash: H("c") });
    await q("INSERT INTO meta.backup_run (kind, ok, started_at, detail) VALUES ('files', false, now(), $1)", ["x".repeat(4000)]);
    await expect(q("INSERT INTO meta.backup_run (kind, ok, started_at, detail) VALUES ('files', false, now(), $1)", ["x".repeat(4001)])).rejects.toThrow(/check constraint/);
  });
});
