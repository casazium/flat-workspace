import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0013 (decision 0044): a share carries its page's workspace, so the member stream filters shares on the
 * workspace and costs one PowerSync parameter result per workspace, not one per page. Triggers keep the column, so no
 * writer sets it. `old` stops at 0012 holding shares, to show the backfill; `db` is fully migrated.
 */

const before = (id: string) => readMigrations().filter((m) => m.id < id);
let old: TestDatabase;
let db: TestDatabase;
let applied: string[];

async function seed(d: TestDatabase): Promise<void> {
  await d.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two'), ('w_three', 'Three')");
  await d.pool.query(
    `INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u1', 'U', 'u1@example.test', true), ('u2', 'V', 'u2@example.test', true)`,
  );
  await d.pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('p1', 'w1', 'a'), ('p2', 'w2', 'a'), ('p3', 'w1', 'b')");
}

beforeAll(async () => {
  [old, db] = await Promise.all([testDatabase(undefined, { migrated: false }), testDatabase()]);
  await migrate(old.pool, before("0013"));
  await seed(old);
  await old.pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('p1', 'u1', 'view'), ('p2', 'u1', 'edit'), ('p1', 'u2', 'edit')");
  applied = await migrate(old.pool);
  await seed(db);
});
afterAll(async () => {
  await Promise.all([old.drop(), db.drop()]);
});

const shares = async (d: TestDatabase) =>
  (await d.pool.query<{ id: string; workspace_id: string }>("SELECT id, workspace_id FROM app.page_share ORDER BY id")).rows;
const share = (page: string, user: string, workspace?: string) =>
  workspace === undefined
    ? db.pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'view')", [page, user])
    : db.pool.query("INSERT INTO app.page_share (page_id, user_id, level, workspace_id) VALUES ($1, $2, 'view', $3)", [page, user, workspace]);
const clear = () => db.pool.query("DELETE FROM app.page_share");

describe("positive", () => {
  it("applies 0013 on a database at 0012, and gives every existing share its page's workspace", async () => {
    expect(applied).toEqual(readMigrations().filter((m) => m.id >= "0013").map((m) => m.id));
    expect(await shares(old)).toEqual([
      { id: "u1:p1", workspace_id: "w1" },
      { id: "u1:p2", workspace_id: "w2" },
      { id: "u2:p1", workspace_id: "w1" },
    ]);
  });

  it("gives a new share its page's workspace without the writer naming it", async () => {
    await clear();
    await share("p1", "u1");
    await share("p2", "u2");
    expect(await shares(db)).toEqual([
      { id: "u1:p1", workspace_id: "w1" },
      { id: "u2:p2", workspace_id: "w2" },
    ]);
  });

  it("moves a page's shares with it should its workspace change", async () => {
    await clear();
    await share("p3", "u1");
    await share("p3", "u2");
    await db.pool.query("UPDATE app.page SET workspace_id = 'w2' WHERE id = 'p3'");
    expect((await shares(db)).map((s) => s.workspace_id)).toEqual(["w2", "w2"]);
    await db.pool.query("UPDATE app.page SET workspace_id = 'w1' WHERE id = 'p3'");
  });
});

describe("negative", () => {
  it("ignores a workspace the writer names that isn't the page's, on insert and on update", async () => {
    await clear();
    await share("p1", "u1", "w2");
    expect(await shares(db)).toEqual([{ id: "u1:p1", workspace_id: "w1" }]);
    await db.pool.query("UPDATE app.page_share SET workspace_id = 'w2' WHERE id = 'u1:p1'");
    expect(await shares(db)).toEqual([{ id: "u1:p1", workspace_id: "w1" }]);
  });

  it("refuses a share of a page that doesn't exist, and leaves nothing behind", async () => {
    await clear();
    await expect(share("p_missing", "u1")).rejects.toThrow();
    await expect(share("p_missing", "u1", "w1")).rejects.toThrow();
    expect(await shares(db)).toEqual([]);
  });

  it("refuses a share with no workspace once the column is required", async () => {
    await clear();
    await share("p1", "u1");
    // Even with the trigger off, as a bulk load might run, the column can't be left empty.
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE app.page_share DISABLE TRIGGER page_share_workspace");
      await expect(client.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('p2', 'u2', 'view')")).rejects.toThrow(/workspace_id/);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
    expect(await shares(db)).toEqual([{ id: "u1:p1", workspace_id: "w1" }]);
  });
});

describe("edge cases", () => {
  it("follows a share moved to a page in another workspace", async () => {
    await clear();
    await share("p1", "u1");
    await db.pool.query("UPDATE app.page_share SET page_id = 'p2' WHERE id = 'u1:p1'");
    expect(await shares(db)).toEqual([{ id: "u1:p2", workspace_id: "w2" }]);
  });

  it("leaves shares untouched when a page changes without changing workspace", async () => {
    await clear();
    await share("p1", "u1");
    const version = async () => (await db.pool.query<{ xmin: string }>("SELECT xmin::text FROM app.page_share")).rows[0]!.xmin;
    const was = await version();
    await db.pool.query("UPDATE app.page SET title = 'renamed', workspace_id = 'w1' WHERE id = 'p1'");
    expect(await version()).toBe(was);
  });

  it("removes a workspace's shares with the workspace, and keeps other workspaces'", async () => {
    await clear();
    await db.pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('p_ü', 'w_three', 'a')");
    await share("p_ü", "u1");
    await share("p1", "u1");
    expect(await shares(db)).toEqual([
      { id: "u1:p1", workspace_id: "w1" },
      { id: "u1:p_ü", workspace_id: "w_three" },
    ]);
    await db.pool.query("DELETE FROM app.workspace WHERE id = 'w_three'");
    expect(await shares(db)).toEqual([{ id: "u1:p1", workspace_id: "w1" }]);
  });

  it("applies once: migrating again changes nothing", async () => {
    expect(await migrate(old.pool)).toEqual([]);
    expect((await shares(old)).length).toBe(3);
  });

  it("applies on a database with no shares", async () => {
    const empty = await testDatabase(undefined, { migrated: false });
    try {
      await migrate(empty.pool, before("0013"));
      expect(await migrate(empty.pool)).toEqual(readMigrations().filter((m) => m.id >= "0013").map((m) => m.id));
      expect((await empty.pool.query("SELECT count(*)::int AS n FROM app.page_share")).rows[0].n).toBe(0);
    } finally {
      await empty.drop();
    }
  });
});
