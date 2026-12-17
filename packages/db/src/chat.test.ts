import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0032 (M6 PR 2c, decision 0082): chat metered as a feature of its own, and the notices at 80% and 100% of
 * a month's AI limit: inbox items about a workspace rather than a page, which go when their person is no longer an
 * owner or admin, sent once a month each.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const notice = (user: string, id = `${user}-n`) => q("INSERT INTO app.notification (id, user_id, workspace_id, page_id, kind, excerpt) VALUES ($1, $2, 'w1', NULL, 'ai_limit', '80')", [id, user]);
const left = async () => (await q("SELECT id FROM app.notification ORDER BY id")).rows.map((r: { id: string }) => r.id);
const usage = (feature: string) =>
  q("INSERT INTO app.ai_usage (workspace_id, user_id, month, feature, mode, model, reserved_micros, payer) VALUES ('w1', 'ada', '2026-12-01', $1, 'managed', 'claude-opus-5-5', 10, 'us')", [feature]);
const member = (user: string, role: string) => q("INSERT INTO app.workspace_member (workspace_id, user_id, role, name) VALUES ('w1', $1, $2, $1)", [user, role]);

beforeAll(async () => {
  db = await testDatabase();
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.workspace");
  await q('DELETE FROM auth."user"');
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
  for (const u of ["ada", "ben", "cy"]) await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [u]);
  await member("ada", "owner");
  await member("ben", "admin");
  await member("cy", "member");
  await q("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('p1', 'w1', 'a', 'Page')");
});

describe("positive", () => {
  it("meters chat as its own feature beside inline assist", async () => {
    await usage("inline");
    await usage("chat");
    expect((await q("SELECT feature FROM app.ai_usage ORDER BY feature")).rows).toEqual([{ feature: "chat" }, { feature: "inline" }]);
  });

  it("keeps a notice about AI without a page or a thread, and mentions and replies as before", async () => {
    await notice("ada");
    await q("INSERT INTO app.notification (id, user_id, workspace_id, page_id, kind) VALUES ('m', 'cy', 'w1', 'p1', 'mention')");
    await q("INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id, created_by) VALUES ('t1', 'p1', 'w1', 'workspace', 'b1', 'ada')");
    await q(`INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, author_id, body) VALUES ('c1', 't1', 'p1', 'w1', 'workspace', 'ada', '{"type":"doc","content":[{"type":"paragraph","content":[{"type":"text","text":"Yes"}]}]}')`);
    await q("INSERT INTO app.notification (id, user_id, workspace_id, page_id, kind, thread_id, comment_id) VALUES ('r', 'cy', 'w1', 'p1', 'reply', 't1', 'c1')");
    expect((await q("SELECT id, kind, page_id, thread_id FROM app.notification ORDER BY id")).rows).toEqual([
      { id: "ada-n", kind: "ai_limit", page_id: null, thread_id: null },
      { id: "m", kind: "mention", page_id: "p1", thread_id: null },
      { id: "r", kind: "reply", page_id: "p1", thread_id: "t1" },
    ]);
  });

  it("records each notice once a month and level", async () => {
    await q("INSERT INTO app.ai_notice (workspace_id, month, percent) VALUES ('w1', '2026-12-01', 80), ('w1', '2026-12-01', 100), ('w1', '2027-01-01', 80)");
    const again = await q("INSERT INTO app.ai_notice (workspace_id, month, percent) VALUES ('w1', '2026-12-01', 80) ON CONFLICT DO NOTHING RETURNING percent");
    expect(again.rowCount).toBe(0);
    await q("DELETE FROM app.workspace WHERE id = 'w1'");
    expect((await q("SELECT count(*)::int AS n FROM app.ai_notice")).rows).toEqual([{ n: 0 }]);
  });
});

describe("negative", () => {
  it("refuses a feature it doesn't know", async () => {
    await expect(usage("mcp")).rejects.toThrow(/ai_usage_feature_check/);
  });

  it("refuses a notice about AI with a page or a thread, any other kind without its page, and a level that isn't 80 or 100", async () => {
    await expect(q("INSERT INTO app.notification (user_id, workspace_id, page_id, kind) VALUES ('ada', 'w1', 'p1', 'ai_limit')")).rejects.toThrow(/notification_page_kind/);
    await expect(q("INSERT INTO app.notification (user_id, workspace_id, page_id, kind) VALUES ('ada', 'w1', NULL, 'mention')")).rejects.toThrow(/notification_page_kind/);
    await q("INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id, created_by) VALUES ('t1', 'p1', 'w1', 'workspace', 'b1', 'ada')");
    await expect(q("INSERT INTO app.notification (user_id, workspace_id, page_id, kind, thread_id) VALUES ('ada', 'w1', NULL, 'ai_limit', 't1')")).rejects.toThrow(/violates check constraint/);
    await expect(q("INSERT INTO app.notification (user_id, workspace_id, page_id, kind) VALUES ('ada', 'w1', 'p1', 'reply')")).rejects.toThrow(/notification_thread_kind/);
    await expect(q("INSERT INTO app.ai_notice (workspace_id, month, percent) VALUES ('w1', '2026-12-01', 90)")).rejects.toThrow(/check/);
    await expect(q("INSERT INTO app.ai_notice (workspace_id, month, percent) VALUES ('w1', '2026-12-02', 80)")).rejects.toThrow(/check/);
  });
});

describe("edge cases", () => {
  it("takes a person's notices about AI when they stop being an owner or admin, or leave, and keeps them otherwise", async () => {
    await notice("ada");
    await notice("ben");
    await q("INSERT INTO app.notification (id, user_id, workspace_id, page_id, kind) VALUES ('ben-m', 'ben', 'w1', 'p1', 'mention')");
    // Owner to admin: still told.
    await q("UPDATE app.workspace_member SET role = 'admin' WHERE user_id = 'ada'");
    expect(await left()).toEqual(["ada-n", "ben-m", "ben-n"]);
    // Admin to member: the notice goes, the mention of a page they still see stays.
    await q("UPDATE app.workspace_member SET role = 'member' WHERE user_id = 'ben'");
    expect(await left()).toEqual(["ada-n", "ben-m"]);
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = 'ada'");
    expect(await left()).toEqual(["ben-m"]);
  });

  it("takes them when the membership is deleted, in the same transaction", async () => {
    await notice("ben");
    await q("DELETE FROM app.workspace_member WHERE user_id = 'ben'");
    expect(await left()).toEqual([]);
  });

  it("still takes a person's stars of pages they lose with the membership, as migration 0026 does", async () => {
    await q("INSERT INTO app.favorite (id, user_id, workspace_id, page_id, sort_key) VALUES ('ben:p1', 'ben', 'w1', 'p1', 'a0000'), ('cy:p1', 'cy', 'w1', 'p1', 'a0000')");
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = 'ben'");
    await q("DELETE FROM app.workspace_member WHERE user_id = 'cy'");
    expect((await q("SELECT id FROM app.favorite ORDER BY id")).rows).toEqual([]);
  });

  it("leaves notices about AI alone when a page moves or a guest's share goes", async () => {
    await notice("ada");
    await q("UPDATE app.page SET scope = 'private', owner_id = 'cy' WHERE id = 'p1'");
    expect(await left()).toEqual(["ada-n"]);
  });
});
