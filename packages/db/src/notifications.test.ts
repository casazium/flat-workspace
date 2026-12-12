import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadPageAccess } from "./access.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0022 (M5 PR 2, decision 0066): a notification is gone in the transaction that takes its page from the
 * person, and `app.sees_page`, which decides that, agrees with `packages/access`.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const BODY = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }] });
const PEOPLE = ["olu", "mel", "gus", "gia", "out"];

beforeAll(async () => {
  db = await testDatabase();
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  for (const u of PEOPLE) await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [u]);
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.page");
  await q("DELETE FROM app.workspace_member");
  await q("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w1', 'olu', 'owner'), ('w1', 'mel', 'member'), ('w1', 'gus', 'guest'), ('w1', 'gia', 'guest'), ('w2', 'out', 'owner')");
  await q("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('p1', 'w1', 'a'), ('p2', 'w1', 'b')");
});

const share = async (user: string, page: string) => {
  await q("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'view')", [page, user]);
  await q("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) VALUES ($1, $2, $3, 'w1', 'view', 'T', 'a')", [`${user}:${page}`, user, page]);
};
const tell = (user: string, page: string) => q("INSERT INTO app.notification (id, user_id, workspace_id, page_id, kind) VALUES ($1, $2, 'w1', $3, 'mention')", [`${user}-${page}`, user, page]);
const left = async () => (await q("SELECT id FROM app.notification ORDER BY id")).rows.map((r: { id: string }) => r.id);
const sees = async (user: string, page: string) => (await q("SELECT app.sees_page($1, $2) AS s", [user, page])).rows[0].s as boolean;

describe("positive", () => {
  it("deletes a removed member's notifications, and nobody else's", async () => {
    await tell("mel", "p1");
    await tell("olu", "p1");
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = 'mel'");
    expect(await left()).toEqual(["olu-p1"]);
  });

  it("deletes a guest's when the share goes, for that page alone", async () => {
    for (const p of ["p1", "p2"]) {
      await share("gus", p);
      await tell("gus", p);
    }
    await q("DELETE FROM app.guest_page WHERE id = 'gus:p1'");
    expect(await left()).toEqual(["gus-p2"]);
  });

  it("deletes everyone's but the owner's when a page moves into a Private section", async () => {
    for (const u of ["olu", "mel"]) await tell(u, "p1");
    await q("UPDATE app.page SET scope = 'private', owner_id = 'mel' WHERE id = 'p1'");
    expect(await left()).toEqual(["mel-p1"]);
  });

  it("goes with its comment, its thread and its page", async () => {
    await q("INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id) VALUES ('t1', 'p1', 'w1', 'workspace', 'b')");
    for (const c of ["c1", "c2"]) await q("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, body) VALUES ($1, 't1', 'p1', 'w1', 'workspace', $2)", [c, BODY]);
    for (const c of ["c1", "c2"]) await q("INSERT INTO app.notification (id, user_id, workspace_id, page_id, kind, thread_id, comment_id) VALUES ($1, 'mel', 'w1', 'p1', 'reply', 't1', $1)", [c]);
    await tell("mel", "p1");
    await q("DELETE FROM app.comment WHERE id = 'c1'");
    expect(await left()).toEqual(["c2", "mel-p1"]);
    await q("DELETE FROM app.comment_thread WHERE id = 't1'");
    expect(await left()).toEqual(["mel-p1"]);
    await q("DELETE FROM app.page WHERE id = 'p1'");
    expect(await left()).toEqual([]);
  });
});

describe("positive, email (M5 PR 3, migration 0023)", () => {
  it("counts a person as told when the notification is made, and has no setting until they choose", async () => {
    await tell("mel", "p1");
    expect((await q("SELECT told_at = created_at AS same FROM app.notification")).rows).toEqual([{ same: true }]);
    await q("INSERT INTO app.notification_setting (id, user_id, workspace_id) VALUES ('mel:w1', 'mel', 'w1')");
    expect((await q("SELECT email FROM app.notification_setting")).rows).toEqual([{ email: true }]);
    await q("DELETE FROM app.notification_setting");
  });

  it("keeps a setting when its person leaves, and drops it with the account or workspace", async () => {
    await q("INSERT INTO app.workspace (id, name) VALUES ('w9', 'Nine')");
    await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('tmp', 'T', 'tmp@example.test', true)`);
    for (const [u, w] of [["tmp", "w1"], ["mel", "w9"], ["mel", "w1"]]) {
      await q("INSERT INTO app.notification_setting (id, user_id, workspace_id, email) VALUES ($1 || ':' || $2, $1, $2, false)", [u, w]);
      await q("INSERT INTO app.notification_email (user_id, workspace_id) VALUES ($1, $2)", [u, w]);
    }
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = 'mel'");
    await q("DELETE FROM app.workspace WHERE id = 'w9'");
    await q(`DELETE FROM auth."user" WHERE id = 'tmp'`);
    expect((await q("SELECT id FROM app.notification_setting")).rows).toEqual([{ id: "mel:w1" }]);
    expect((await q("SELECT user_id, workspace_id FROM app.notification_email")).rows).toEqual([{ user_id: "mel", workspace_id: "w1" }]);
  });
});

describe("negative", () => {
  it("refuses a setting whose id isn't its person and workspace", async () => {
    await expect(q("INSERT INTO app.notification_setting (id, user_id, workspace_id) VALUES ('olu:w1', 'olu', 'w2')")).rejects.toThrow(/check/);
  });

  it("refuses a kind it doesn't know, a comment's without its comment, a mention with one, and a long excerpt", async () => {
    const put = (columns: string, values: string) => q(`INSERT INTO app.notification (user_id, workspace_id, page_id, ${columns}) VALUES ('mel', 'w1', 'p1', ${values})`);
    await expect(put("kind", "'reply'")).rejects.toThrow(/check/);
    await q("INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id) VALUES ('t1', 'p1', 'w1', 'workspace', 'b')");
    await q("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, body) VALUES ('c1', 't1', 'p1', 'w1', 'workspace', $1)", [BODY]);
    await expect(put("kind, thread_id, comment_id", "'share', 't1', 'c1'")).rejects.toThrow(/notification_kind_check/);
    await expect(put("kind, thread_id", "'reply', 't1'")).rejects.toThrow(/check/);
    await expect(put("kind, thread_id", "'mention', 't1'")).rejects.toThrow(/check/);
    await expect(put("kind, excerpt", `'mention', '${"x".repeat(301)}'`)).rejects.toThrow(/excerpt/);
    await put("kind, excerpt", `'mention', '${"x".repeat(300)}'`);
  });

  it("keeps a person's notification when a change doesn't take the page from them", async () => {
    await tell("mel", "p1");
    await q("UPDATE app.workspace_member SET role = 'admin' WHERE user_id = 'mel'");
    await q("UPDATE app.page SET title = 'New', parent_id = 'p2', trashed_at = now() WHERE id = 'p1'");
    expect(await left()).toEqual(["mel-p1"]);
  });

  it("gives one person one notification per comment", async () => {
    await q("INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id) VALUES ('t1', 'p1', 'w1', 'workspace', 'b')");
    await q("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, body) VALUES ('c1', 't1', 'p1', 'w1', 'workspace', $1)", [BODY]);
    const put = () => q("INSERT INTO app.notification (user_id, workspace_id, page_id, kind, thread_id, comment_id) VALUES ('mel', 'w1', 'p1', 'reply', 't1', 'c1')");
    await put();
    await expect(put()).rejects.toThrow(/unique/);
  });
});

describe("edge cases", () => {
  it("waits for the end of the transaction: a member made a guest of the page keeps its notification, and loses others", async () => {
    await tell("mel", "p1");
    await tell("mel", "p2");
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("UPDATE app.workspace_member SET role = 'guest' WHERE user_id = 'mel'");
      await client.query("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) VALUES ('mel:p1', 'mel', 'p1', 'w1', 'view', 'T', 'a')");
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    expect(await left()).toEqual(["mel-p1"]);
  });

  it("follows a shared database to its rows", async () => {
    await q("INSERT INTO app.page (id, workspace_id, sort_key, kind) VALUES ('db', 'w1', 'c', 'database')");
    await q("INSERT INTO app.page (id, workspace_id, sort_key, kind, parent_id) VALUES ('row', 'w1', 'd', 'row', 'db')");
    await share("gus", "db");
    await tell("gus", "row");
    expect(await left()).toEqual(["gus-row"]);
    await q("DELETE FROM app.guest_page WHERE id = 'gus:db'");
    expect(await left()).toEqual([]);
  });

  it("agrees with packages/access about every person and page that isn't in the trash", async () => {
    await q("INSERT INTO app.page (id, workspace_id, sort_key, kind) VALUES ('db', 'w1', 'c', 'database')");
    await q("INSERT INTO app.page (id, workspace_id, sort_key, kind, parent_id) VALUES ('row', 'w1', 'd', 'row', 'db')");
    await q("INSERT INTO app.page (id, workspace_id, sort_key, scope, owner_id) VALUES ('mine', 'w1', 'e', 'private', 'mel')");
    await q("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('far', 'w2', 'a')");
    await share("gus", "db");
    await share("gia", "p1");
    const check = async () => {
      let yes = 0;
      for (const page of ["p1", "p2", "db", "row", "mine", "far", "nope"])
        for (const user of [...PEOPLE, "nobody"]) {
          const expected = (await loadPageAccess(db.pool, user, page)) !== "none";
          expect(await sees(user, page), `${user} on ${page}`).toBe(expected);
          if (expected) yes++;
        }
      return yes;
    };
    expect(await check()).toBe(13);
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE user_id IN ('mel', 'gia')");
    expect(await check()).toBe(7);
  });
});
