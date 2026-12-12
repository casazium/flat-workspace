import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0021 (M5 PR 1, decision 0065): comment threads and comments carry their page's workspace, section and owner,
 * kept by triggers whoever writes them; guests get copies of the threads and comments on pages they can see, kept
 * by triggers too; and share levels gain `comment`.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const BODY = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "hi" }] }] });

beforeAll(async () => {
  db = await testDatabase();
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u1', 'U', 'u1@example.test', true), ('u2', 'V', 'u2@example.test', true), ('g1', 'G', 'g1@example.test', true), ('g2', 'H', 'g2@example.test', true)`);
  await q("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w1', 'u1', 'owner'), ('w1', 'u2', 'member'), ('w1', 'g1', 'guest'), ('w1', 'g2', 'guest')");
}, 60_000);
afterAll(async () => {
  await db.drop();
});
beforeEach(async () => {
  await q("DELETE FROM app.page");
  await q("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('p1', 'w1', 'a', 'Plan'), ('p2', 'w1', 'b', 'Other')");
});

const guestRow = (user: string, page: string, level = "view") =>
  q("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) VALUES ($1, $2, $3, 'w1', $4, 'T', 'a')", [`${user}:${page}`, user, page, level]);
const thread = (id: string, page = "p1", extra = "") =>
  q(`INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id, quote, created_by${extra === "" ? "" : ", anchor_start, anchor_end"}) VALUES ($1, $2, 'w2', 'private', 'b_1', 'quoted', 'u1'${extra === "" ? "" : ", 'AAA', 'BBB'"})`, [id, page]);
const comment = (id: string, threadId = "t1") => q("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, author_id, body) VALUES ($1, $2, 'nope', 'w2', 'private', 'u1', $3)", [id, threadId, BODY]);
const placed = async (table: string) =>
  (await q(`SELECT page_id, workspace_id, scope, owner_id, owner_removed FROM app.${table} ORDER BY id`)).rows as { page_id: string; workspace_id: string; scope: string; owner_id: string | null; owner_removed: boolean }[];
const copies = async (table: string) => (await q(`SELECT id FROM app.${table} ORDER BY id`)).rows.map((r: { id: string }) => r.id);

describe("positive", () => {
  it("gives threads and comments their page's workspace and section, whatever the writer named", async () => {
    await thread("t1");
    await comment("c1");
    for (const table of ["comment_thread", "comment"]) expect(await placed(table), table).toEqual([{ page_id: "p1", workspace_id: "w1", scope: "workspace", owner_id: null, owner_removed: false }]);
  });

  it("moves threads and comments with their page into a Private section, and with the owner's removal", async () => {
    await thread("t1");
    await comment("c1");
    await q("UPDATE app.page SET scope = 'private', owner_id = 'u2' WHERE id = 'p1'");
    for (const table of ["comment_thread", "comment"]) expect(await placed(table), table).toEqual([{ page_id: "p1", workspace_id: "w1", scope: "private", owner_id: "u2", owner_removed: false }]);
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = 'u2'");
    expect((await placed("comment"))[0]!.owner_removed).toBe(true);
    await q("UPDATE app.workspace_member SET removed_at = NULL WHERE user_id = 'u2'");
    await q("UPDATE app.page SET scope = 'workspace', owner_id = NULL WHERE id = 'p1'");
    expect(await placed("comment")).toEqual([{ page_id: "p1", workspace_id: "w1", scope: "workspace", owner_id: null, owner_removed: false }]);
  });

  it("copies threads and comments to each guest who can see the page, and their changes", async () => {
    await guestRow("g1", "p1");
    await guestRow("g2", "p1", "comment");
    await thread("t1", "p1", "anchored");
    await comment("c1");
    expect(await copies("guest_comment_thread")).toEqual(["g1:t1", "g2:t1"]);
    expect(await copies("guest_comment")).toEqual(["g1:c1", "g2:c1"]);
    await q("UPDATE app.comment_thread SET resolved_at = now(), resolved_by = 'u2' WHERE id = 't1'");
    await q("UPDATE app.comment SET body = $1, edited_at = now() WHERE id = 'c1'", [JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "edited" }] }] })]);
    const t = (await q("SELECT resolved_by, anchor_start, anchor_end, quote, created_by FROM app.guest_comment_thread WHERE id = 'g2:t1'")).rows[0];
    expect(t).toEqual({ resolved_by: "u2", anchor_start: "AAA", anchor_end: "BBB", quote: "quoted", created_by: "u1" });
    const c = (await q("SELECT body->'content'->0->'content'->0->>'text' AS text, edited_at IS NOT NULL AS edited, thread_id, author_id FROM app.guest_comment WHERE id = 'g1:c1'")).rows[0];
    expect(c).toEqual({ text: "edited", edited: true, thread_id: "t1", author_id: "u1" });
  });

  it("brings a page's threads to a guest it's newly shared with, and takes them away when it's unshared", async () => {
    await thread("t1");
    await comment("c1");
    await thread("t2", "p2");
    await guestRow("g1", "p1");
    expect(await copies("guest_comment_thread")).toEqual(["g1:t1"]);
    expect(await copies("guest_comment")).toEqual(["g1:c1"]);
    await q("DELETE FROM app.guest_page WHERE id = 'g1:p1'");
    expect(await copies("guest_comment_thread")).toEqual([]);
    expect(await copies("guest_comment")).toEqual([]);
  });

  it("takes share and guest levels of comment", async () => {
    await q("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('p1', 'g1', 'comment')");
    await guestRow("g1", "p1", "comment");
    expect((await q("SELECT level FROM app.guest_page WHERE id = 'g1:p1'")).rows).toEqual([{ level: "comment" }]);
  });
});

describe("negative", () => {
  it("refuses a thread on a page that doesn't exist, and a comment in a thread that doesn't", async () => {
    await expect(thread("t1", "nope")).rejects.toMatchObject({ code: "23503" });
    await expect(comment("c1", "nope")).rejects.toMatchObject({ code: "23503" });
  });

  it.each([
    ["a blank block id", "INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id) VALUES ('t9', 'p1', 'w1', 'workspace', ' ')"],
    ["one end of a range", "INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id, anchor_start) VALUES ('t9', 'p1', 'w1', 'workspace', 'b', 'AAA')"],
    ["a quote over 500 characters", `INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id, quote) VALUES ('t9', 'p1', 'w1', 'workspace', 'b', '${"x".repeat(501)}')`],
    ["a resolver without a time", "INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id, resolved_by) VALUES ('t9', 'p1', 'w1', 'workspace', 'b', 'u1')"],
    ["a blank id", "INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id) VALUES ('', 'p1', 'w1', 'workspace', 'b')"],
    ["another share level", "INSERT INTO app.page_share (page_id, user_id, level) VALUES ('p1', 'g1', 'own')"],
  ])("refuses %s", async (_name, sql) => {
    await expect(q(sql)).rejects.toMatchObject({ code: "23514" });
  });

  it("refuses a comment body that isn't an object", async () => {
    await thread("t1");
    await expect(q("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, body) VALUES ('c9', 't1', 'p1', 'w1', 'workspace', '[1]')")).rejects.toMatchObject({ code: "23514" });
  });

  it("refuses a copy for a page that isn't shared with the guest", async () => {
    await thread("t1");
    await expect(q("INSERT INTO app.guest_comment_thread (id, user_id, page_id, thread_id, workspace_id, block_id, quote, created_at) VALUES ('g1:t1', 'g1', 'p1', 't1', 'w1', 'b', '', now())")).rejects.toMatchObject({ code: "23503" });
  });
});

describe("edge cases", () => {
  it("deletes threads, comments and copies with their page", async () => {
    await guestRow("g1", "p1");
    await thread("t1");
    await comment("c1");
    await q("DELETE FROM app.page WHERE id = 'p1'");
    for (const table of ["comment_thread", "comment", "guest_comment_thread", "guest_comment"]) expect(await copies(table), table).toEqual([]);
  });

  it("deletes a thread's comments and their copies with it, and leaves other threads", async () => {
    await guestRow("g1", "p1");
    await thread("t1");
    await thread("t2");
    await comment("c1", "t1");
    await comment("c2", "t2");
    await q("DELETE FROM app.comment_thread WHERE id = 't1'");
    expect(await copies("comment")).toEqual(["c2"]);
    expect(await copies("guest_comment")).toEqual(["g1:c2"]);
    expect(await copies("guest_comment_thread")).toEqual(["g1:t2"]);
  });

  it("keeps comments when their author's account is deleted, with no author", async () => {
    await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u9', 'Gone', 'u9@example.test', true)`);
    await thread("t1");
    await q("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, author_id, body) VALUES ('c1', 't1', 'p1', 'w1', 'workspace', 'u9', $1)", [BODY]);
    await q(`DELETE FROM auth."user" WHERE id = 'u9'`);
    expect((await q("SELECT author_id FROM app.comment WHERE id = 'c1'")).rows).toEqual([{ author_id: null }]);
  });

  it("re-sharing a page whose guest row is written again leaves exactly one copy each", async () => {
    await thread("t1");
    await guestRow("g1", "p1");
    await q("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) VALUES ('g1:p1', 'g1', 'p1', 'w1', 'edit', 'T', 'a') ON CONFLICT (id) DO UPDATE SET level = EXCLUDED.level");
    expect(await copies("guest_comment_thread")).toEqual(["g1:t1"]);
  });

  it("takes a body of exactly 200,000 bytes, as Postgres writes it, and refuses one more", async () => {
    await thread("t1");
    const body = (n: number) => JSON.stringify({ type: "doc", x: "y".repeat(n) });
    const insert = (id: string, n: number) => q("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, body) VALUES ($1, 't1', 'p1', 'w1', 'workspace', $2)", [id, body(n)]);
    await insert("c0", 0);
    const base = Number((await q("SELECT octet_length(body::text) AS n FROM app.comment WHERE id = 'c0'")).rows[0].n);
    await insert("c1", 200_000 - base);
    expect((await q("SELECT octet_length(body::text) AS n FROM app.comment WHERE id = 'c1'")).rows[0].n).toBe(200_000);
    await expect(insert("c2", 200_001 - base)).rejects.toMatchObject({ code: "23514" });
  });
});
