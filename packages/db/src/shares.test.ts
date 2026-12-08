import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0006's rules (M2 PR 8b): shares and memberships carry the row id PowerSync names them by, kept by a
 * trigger whoever writes them, and read-only links store only a token hash and go with their page. apps/server's
 * upload tests cover the writes; this covers what the database does on its own.
 */

let db: TestDatabase;
const HASH = "a".repeat(64);
beforeAll(async () => {
  db = await testDatabase();
  await db.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w:2', 'Two')");
  await db.pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u1', 'U', 'u1@example.test', true), ('u2', 'V', 'u2@example.test', true)`);
  await db.pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('p1', 'w1', 'a'), ('p:2', 'w1', 'b')");
});
afterAll(async () => {
  await db.drop();
});

describe("positive", () => {
  it("names a share and a membership by user and page or workspace, without the writer saying so", async () => {
    await db.pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('p1', 'u1', 'view')");
    await db.pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w1', 'u1', 'owner')");
    expect((await db.pool.query("SELECT id FROM app.page_share WHERE page_id = 'p1'")).rows).toEqual([{ id: "u1:p1" }]);
    expect((await db.pool.query("SELECT id FROM app.workspace_member WHERE workspace_id = 'w1'")).rows).toEqual([{ id: "u1:w1" }]);
  });

  it("stores a link with a token hash, switched on by default, and deletes it with its page", async () => {
    await db.pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('p3', 'w1', 'c')");
    await db.pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, token_hash, created_by) VALUES ('l1', 'p3', 'w1', $1, 'u1')", [HASH]);
    expect((await db.pool.query("SELECT links_enabled FROM app.workspace WHERE id = 'w1'")).rows[0]).toEqual({ links_enabled: true });
    await db.pool.query("DELETE FROM app.page WHERE id = 'p3'");
    expect((await db.pool.query("SELECT 1 FROM app.page_link WHERE id = 'l1'")).rowCount).toBe(0);
  });
});

describe("negative", () => {
  it("overrides an id a writer sets wrongly, and refuses a link without a proper hash", async () => {
    await db.pool.query("INSERT INTO app.page_share (id, page_id, user_id, level) VALUES ('wrong', 'p1', 'u2', 'edit')");
    expect((await db.pool.query("SELECT id FROM app.page_share WHERE user_id = 'u2'")).rows).toEqual([{ id: "u2:p1" }]);
    await expect(db.pool.query("UPDATE app.page_share SET id = 'other' WHERE user_id = 'u2'")).resolves.toBeDefined();
    expect((await db.pool.query("SELECT id FROM app.page_share WHERE user_id = 'u2'")).rows).toEqual([{ id: "u2:p1" }]);
    await expect(db.pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, token_hash, created_by) VALUES ('l2', 'p1', 'w1', 'plain-token', 'u1')")).rejects.toThrow(/check/);
  });

  it("refuses a link whose maker isn't an account, and two links with one token", async () => {
    await expect(db.pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, token_hash, created_by) VALUES ('l3', 'p1', 'w1', $1, 'nobody')", ["b".repeat(64)])).rejects.toThrow(/foreign key/);
    await db.pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, token_hash, created_by) VALUES ('l4', 'p1', 'w1', $1, 'u1')", ["c".repeat(64)]);
    await expect(db.pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, token_hash, created_by) VALUES ('l5', 'p1', 'w1', $1, 'u1')", ["c".repeat(64)])).rejects.toThrow(/unique/);
  });
});

describe("edge cases", () => {
  it("keeps ids right for pages and workspaces whose ids hold colons", async () => {
    await db.pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('p:2', 'u1', 'view')");
    await db.pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w:2', 'u2', 'member')");
    expect((await db.pool.query("SELECT id FROM app.page_share WHERE page_id = 'p:2'")).rows).toEqual([{ id: "u1:p:2" }]);
    expect((await db.pool.query("SELECT id FROM app.workspace_member WHERE workspace_id = 'w:2'")).rows).toEqual([{ id: "u2:w:2" }]);
  });

  it("keeps a membership's id through a role change and a removal", async () => {
    await db.pool.query("UPDATE app.workspace_member SET role = 'guest', removed_at = now() WHERE workspace_id = 'w:2' AND user_id = 'u2'");
    expect((await db.pool.query("SELECT id, role FROM app.workspace_member WHERE workspace_id = 'w:2'")).rows).toEqual([{ id: "u2:w:2", role: "guest" }]);
  });
});
