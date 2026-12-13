import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0026 (M1b PR 1, decision 0072): a star is one row per person and page, and goes in the transaction that takes
 * its page from them. The triggers are the ones notifications use, whose rule `notifications.test.ts` holds equal to
 * `packages/access`.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);

beforeAll(async () => {
  db = await testDatabase();
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  for (const u of ["olu", "mel", "gus"]) await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [u]);
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.page");
  await q("DELETE FROM app.workspace_member");
  await q("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w1', 'olu', 'owner'), ('w1', 'mel', 'member'), ('w1', 'gus', 'guest'), ('w2', 'mel', 'member')");
  await q("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('p1', 'w1', 'a'), ('p2', 'w1', 'b'), ('far', 'w2', 'a')");
});

const share = async (user: string, page: string) => {
  await q("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'view')", [page, user]);
  await q("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) VALUES ($1 || ':' || $2, $1, $2, 'w1', 'view', 'T', 'a')", [user, page]);
};
const star = (user: string, page: string, workspace = "w1", key = "a0000") => q("INSERT INTO app.favorite (id, user_id, workspace_id, page_id, sort_key) VALUES ($1 || ':' || $2, $1, $3, $2, $4)", [user, page, workspace, key]);
const left = async () => (await q("SELECT id FROM app.favorite ORDER BY id")).rows.map((r: { id: string }) => r.id);

describe("positive", () => {
  it("deletes a removed member's stars in that workspace, and nothing else", async () => {
    await star("mel", "p1");
    await star("olu", "p1");
    await star("mel", "far", "w2");
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = 'mel' AND workspace_id = 'w1'");
    expect(await left()).toEqual(["mel:far", "olu:p1"]);
  });

  it("deletes a guest's when the share goes, for that page alone", async () => {
    for (const p of ["p1", "p2"]) {
      await share("gus", p);
      await star("gus", p);
    }
    await q("DELETE FROM app.guest_page WHERE id = 'gus:p1'");
    expect(await left()).toEqual(["gus:p2"]);
  });

  it("deletes everyone's but the owner's when a page moves into a Private section", async () => {
    for (const u of ["olu", "mel"]) await star(u, "p1");
    await q("UPDATE app.page SET scope = 'private', owner_id = 'mel' WHERE id = 'p1'");
    expect(await left()).toEqual(["mel:p1"]);
  });

  it("goes with its page, its account and its workspace", async () => {
    await q("INSERT INTO app.workspace (id, name) VALUES ('w9', 'Nine')");
    await q("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('p9', 'w9', 'a')");
    await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('tmp', 'T', 'tmp@example.test', true)`);
    await star("mel", "p1");
    await star("tmp", "p2");
    await star("mel", "p9", "w9");
    await star("mel", "p2");
    await q("DELETE FROM app.page WHERE id = 'p1'");
    await q(`DELETE FROM auth."user" WHERE id = 'tmp'`);
    await q("DELETE FROM app.workspace WHERE id = 'w9'");
    expect(await left()).toEqual(["mel:p2"]);
  });
});

describe("negative", () => {
  it("refuses an id that isn't its person and page, a second star on a page, and a page that doesn't exist", async () => {
    await expect(q("INSERT INTO app.favorite (id, user_id, workspace_id, page_id, sort_key) VALUES ('olu:p1', 'mel', 'w1', 'p1', 'a')")).rejects.toThrow(/check/);
    await star("mel", "p1");
    await expect(star("mel", "p1")).rejects.toThrow(/duplicate/);
    await expect(star("mel", "nope")).rejects.toThrow(/foreign key/);
  });

  it("refuses an empty sort key and one over 200 characters", async () => {
    await expect(star("mel", "p1", "w1", "")).rejects.toThrow(/sort_key/);
    await expect(star("mel", "p1", "w1", "a".repeat(201))).rejects.toThrow(/sort_key/);
    await star("mel", "p1", "w1", "a".repeat(200));
  });

  it("keeps a star when a change doesn't take the page: a rename, a move, the trash, a new role", async () => {
    await star("mel", "p1");
    await q("UPDATE app.workspace_member SET role = 'admin' WHERE user_id = 'mel'");
    await q("UPDATE app.page SET title = 'New', parent_id = 'p2', trashed_at = now() WHERE id = 'p1'");
    await q("UPDATE app.page SET trashed_at = NULL WHERE id = 'p1'");
    expect(await left()).toEqual(["mel:p1"]);
  });
});

describe("edge cases", () => {
  it("waits for the end of the transaction: a member made a guest of one page keeps that star, and loses others", async () => {
    await star("mel", "p1");
    await star("mel", "p2");
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE app.workspace_member SET role = 'guest' WHERE user_id = 'mel' AND workspace_id = 'w1'");
      await client.query("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) VALUES ('mel:p1', 'mel', 'p1', 'w1', 'view', 'T', 'a')");
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(await left()).toEqual(["mel:p1"]);
  });

  it("follows a shared database to its rows", async () => {
    await q("INSERT INTO app.page (id, workspace_id, sort_key, kind) VALUES ('db', 'w1', 'c', 'database')");
    await q("INSERT INTO app.page (id, workspace_id, sort_key, kind, parent_id) VALUES ('row', 'w1', 'd', 'row', 'db')");
    await share("gus", "db");
    await star("gus", "row");
    expect(await left()).toEqual(["gus:row"]);
    await q("DELETE FROM app.guest_page WHERE id = 'gus:db'");
    expect(await left()).toEqual([]);
  });

  it("still deletes notifications, whose functions it replaced", async () => {
    await q("INSERT INTO app.notification (id, user_id, workspace_id, page_id, kind) VALUES ('n1', 'mel', 'w1', 'p1', 'mention'), ('n2', 'olu', 'w1', 'p1', 'mention')");
    await star("mel", "p1");
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = 'mel' AND workspace_id = 'w1'");
    expect((await q("SELECT id FROM app.notification")).rows).toEqual([{ id: "n2" }]);
    expect(await left()).toEqual([]);
  });
});
