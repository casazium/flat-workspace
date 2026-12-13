import type { Role } from "@workspace/access";
import { testDatabase } from "@workspace/db/testing";
import { afterAll, describe, expect, it } from "vitest";
import { applyUpload, type Result } from "./apply.ts";
import { commentNames, MAX_COMMENTS_PER_THREAD, MAX_THREADS_PER_PAGE } from "./comments.ts";
import { parseUpload, type Op } from "./parse.ts";

/**
 * Writes to comments through the upload endpoint (docs/design/m5-comments.md, "Comments: sync and writes"; M5 PR 1):
 * threads and comments as members, guests at each level and Private owners write them, with what Postgres keeps for
 * guests. Each test makes its own workspace.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const NOW = Date.UTC(2026, 11, 11, 12);

async function person(ws: string | null, role: Role = "member"): Promise<string> {
  const user = id("u");
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  if (ws !== null) await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [ws, user, role]);
  return user;
}

type RawOp = { op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data?: Record<string, unknown> };
let opCount = 0;
const raw = (o: RawOp) => ({ op: o.op, table: o.table, id: o.id, ...(o.data === undefined ? {} : { data: o.data }), metadata: JSON.stringify({ opId: `op_${++opCount}`, createdAt: NOW - 1000 }) });
async function upload(actor: string, ops: RawOp[]): Promise<Result[]> {
  return (await applyUpload(pool, actor, parseUpload({ installId: "i1", ops: ops.map(raw) }), { now: NOW })).results;
}
const statuses = (results: Result[]) => results.map((r) => r.status);

const text = (t: string) => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
const newPage = (pageId: string, ws: string, scope = "workspace"): RawOp => ({ op: "PUT", table: "page", id: pageId, data: { workspace_id: ws, parent_id: null, sort_key: "a", title: pageId, kind: "page", scope } });
const newThread = (thread: string, page: string, extra: Record<string, unknown> = {}): RawOp => ({
  op: "PUT",
  table: "comment_thread",
  id: thread,
  data: { page_id: page, block_id: "b_1", anchor_start: "AAA=", anchor_end: "BBB=", quote: "the text", ...extra },
});
const newComment = (comment: string, thread: string, body = text("Looks good")): RawOp => ({ op: "PUT", table: "comment", id: comment, data: { thread_id: thread, body } });
const share = (user: string, page: string, level: string): RawOp => ({ op: "PUT", table: "page_share", id: `${user}:${page}`, data: { level } });

type Ws = { ws: string; owner: string; member: string; page: string };
async function setup(): Promise<Ws> {
  const ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  const owner = await person(ws, "owner");
  const member = await person(ws);
  const page = id("p");
  expect(statuses(await upload(owner, [newPage(page, ws)]))).toEqual(["applied"]);
  return { ws, owner, member, page };
}
const rows = async (sql: string, params: unknown[]) => (await pool.query(sql, params)).rows;

describe("positive", () => {
  it("lets a member start a thread with its first comment in one upload, and keeps who wrote it", async () => {
    const { member, page, ws } = await setup();
    const thread = id("t");
    const comment = id("c");
    expect(statuses(await upload(member, [newThread(thread, page), newComment(comment, thread)]))).toEqual(["applied", "applied"]);
    expect(await rows("SELECT page_id, workspace_id, scope, block_id, anchor_start, anchor_end, quote, created_by, resolved_at FROM app.comment_thread WHERE id = $1", [thread])).toEqual([
      { page_id: page, workspace_id: ws, scope: "workspace", block_id: "b_1", anchor_start: "AAA=", anchor_end: "BBB=", quote: "the text", created_by: member, resolved_at: null },
    ]);
    const [c] = await rows("SELECT thread_id, page_id, author_id, body, edited_at FROM app.comment WHERE id = $1", [comment]);
    expect(c).toEqual({ thread_id: thread, page_id: page, author_id: member, body: JSON.parse(text("Looks good")), edited_at: null });
  });

  it("lets anyone who can comment reply, resolve and reopen, and the author edit their own", async () => {
    const { owner, member, page } = await setup();
    const thread = id("t");
    const first = id("c");
    await upload(member, [newThread(thread, page), newComment(first, thread)]);
    const reply = id("c");
    expect(statuses(await upload(owner, [newComment(reply, thread, text("Agreed")), { op: "PATCH", table: "comment_thread", id: thread, data: { resolved_at: "2026-01-01T00:00:00Z" } }]))).toEqual(["applied", "applied"]);
    const [resolved] = await rows("SELECT resolved_by, resolved_at IS NOT NULL AS done FROM app.comment_thread WHERE id = $1", [thread]);
    expect(resolved).toEqual({ resolved_by: owner, done: true });
    expect(statuses(await upload(member, [{ op: "PATCH", table: "comment_thread", id: thread, data: { resolved_at: null } }, { op: "PATCH", table: "comment", id: first, data: { body: text("Edited") } }]))).toEqual([
      "applied",
      "applied",
    ]);
    const [edited] = await rows("SELECT body->'content'->0->'content'->0->>'text' AS t, edited_at IS NOT NULL AS edited FROM app.comment WHERE id = $1", [first]);
    expect(edited).toEqual({ t: "Edited", edited: true });
    expect(await rows("SELECT resolved_at, resolved_by FROM app.comment_thread WHERE id = $1", [thread])).toEqual([{ resolved_at: null, resolved_by: null }]);
  });

  it("lets a guest with comment write, keeps copies for every guest of the page, and an admin delete theirs", async () => {
    const { owner, page, ws } = await setup();
    const commenter = await person(ws, "guest");
    const viewer = await person(ws, "guest");
    const admin = await person(ws, "admin");
    expect(statuses(await upload(owner, [share(commenter, page, "comment"), share(viewer, page, "view")]))).toEqual(["applied", "applied"]);
    expect(await rows("SELECT level FROM app.guest_page WHERE user_id = $1", [commenter])).toEqual([{ level: "comment" }]);
    const thread = id("t");
    const comment = id("c");
    expect(statuses(await upload(commenter, [newThread(thread, page), newComment(comment, thread)]))).toEqual(["applied", "applied"]);
    expect((await rows("SELECT user_id FROM app.guest_comment WHERE comment_id = $1 ORDER BY user_id", [comment])).map((r) => r.user_id).sort()).toEqual([commenter, viewer].sort());
    expect(statuses(await upload(admin, [{ op: "DELETE", table: "comment", id: comment }]))).toEqual(["applied"]);
    expect(await rows("SELECT id FROM app.comment_thread WHERE id = $1", [thread])).toEqual([]);
    expect(await rows("SELECT id FROM app.guest_comment_thread WHERE thread_id = $1", [thread])).toEqual([]);
  });

  it("lets the owner of a Private page comment there, and the comments go with the page to the workspace", async () => {
    const { member, ws } = await setup();
    const mine = id("p");
    const thread = id("t");
    expect(statuses(await upload(member, [newPage(mine, ws, "private"), newThread(thread, mine), newComment(id("c"), thread)]))).toEqual(["applied", "applied", "applied"]);
    expect(await rows("SELECT scope, owner_id FROM app.comment WHERE thread_id = $1", [thread])).toEqual([{ scope: "private", owner_id: member }]);
    expect(statuses(await upload(member, [{ op: "PATCH", table: "page", id: mine, data: { scope: "workspace" } }]))).toEqual(["applied"]);
    expect(await rows("SELECT scope, owner_id FROM app.comment WHERE thread_id = $1", [thread])).toEqual([{ scope: "workspace", owner_id: null }]);
  });

  it("deletes a thread and its comments for its only author, and keeps a thread whose reply is deleted", async () => {
    const { member, owner, page } = await setup();
    const t1 = id("t");
    await upload(member, [newThread(t1, page), newComment(id("c"), t1), newComment(id("c"), t1)]);
    expect(statuses(await upload(member, [{ op: "DELETE", table: "comment_thread", id: t1 }]))).toEqual(["applied"]);
    expect(await rows("SELECT id FROM app.comment WHERE thread_id = $1", [t1])).toEqual([]);
    const t2 = id("t");
    const reply = id("c");
    await upload(member, [newThread(t2, page), newComment(id("c"), t2)]);
    await upload(owner, [newComment(reply, t2)]);
    expect(statuses(await upload(owner, [{ op: "DELETE", table: "comment", id: reply }]))).toEqual(["applied"]);
    expect(await rows("SELECT count(*)::int AS n FROM app.comment WHERE thread_id = $1", [t2])).toEqual([{ n: 1 }]);
  });

  it("names a thread's page, and an existing thread or comment, for the upload's scope", () => {
    const op = (o: Partial<Op>): Op => ({ op: "PUT", table: "comment_thread", id: "x", data: {}, opId: "o", createdAt: 0, hash: "h", ...o }) as Op;
    expect(commentNames(op({ data: { page_id: "p1" } }))).toEqual({ pages: ["p1"], rows: [] });
    expect(commentNames(op({ table: "comment", data: { thread_id: "t1" } }))).toEqual({ pages: [], rows: [["comment_thread", "t1"]] });
    expect(commentNames(op({ table: "comment", op: "PATCH" }))).toEqual({ pages: [], rows: [["comment", "x"]] });
    expect(commentNames(op({ op: "DELETE" }))).toEqual({ pages: [], rows: [["comment_thread", "x"]] });
  });
});

describe("negative", () => {
  it("refuses a guest who can only view, and says the page isn't there to someone who can't see it", async () => {
    const { owner, page, ws } = await setup();
    const viewer = await person(ws, "guest");
    const stranger = await person(null);
    const other = await person(ws, "guest");
    await upload(owner, [share(viewer, page, "view")]);
    expect(await upload(viewer, [newThread(id("t"), page)])).toMatchObject([{ status: "rejected:forbidden", reason: "you can view this page but not comment on it" }]);
    expect(statuses(await upload(stranger, [newThread(id("t"), page)]))).toEqual(["rejected:not_found"]);
    expect(statuses(await upload(other, [newThread(id("t"), page)]))).toEqual(["rejected:not_found"]);
  });

  it("hides a thread from someone who can't see its page, whatever they try", async () => {
    const { member, page, ws } = await setup();
    const thread = id("t");
    const comment = id("c");
    await upload(member, [newThread(thread, page), newComment(comment, thread)]);
    const other = await person(ws, "guest");
    for (const op of [newComment(id("c"), thread), { op: "PATCH", table: "comment_thread", id: thread, data: { resolved_at: "x" } }, { op: "DELETE", table: "comment", id: comment }, { op: "PATCH", table: "comment", id: comment, data: { body: text("x") } }] as RawOp[]) {
      const [refused] = await upload(other, [op]);
      expect(refused).toMatchObject({ status: "rejected:not_found" });
      // Nor is the page named, which would say the thread exists.
      expect(refused!.reason).not.toContain(page);
    }
  });

  it("keeps a reply its thread's starter hadn't seen when they delete their comment, or try the whole thread", async () => {
    const { owner, member, page } = await setup();
    const [thread, first, reply] = [id("t"), id("c"), id("c")];
    await upload(member, [newThread(thread, page), newComment(first, thread)]);
    await upload(owner, [newComment(reply, thread)]);
    expect(statuses(await upload(member, [{ op: "DELETE", table: "comment_thread", id: thread }]))).toEqual(["rejected:forbidden"]);
    const left = async () => (await pool.query<{ id: string }>("SELECT id FROM app.comment WHERE thread_id = $1 ORDER BY id", [thread])).rows.map((r) => r.id);
    expect(await left()).toEqual([first, reply].sort());
    expect(statuses(await upload(member, [{ op: "DELETE", table: "comment", id: first }]))).toEqual(["applied"]);
    expect(await left()).toEqual([reply]);
    // The last comment takes the thread with it.
    expect(statuses(await upload(owner, [{ op: "DELETE", table: "comment", id: reply }]))).toEqual(["applied"]);
    expect((await pool.query("SELECT 1 FROM app.comment_thread WHERE id = $1", [thread])).rowCount).toBe(0);
  });

  it("refuses editing another's comment, and deleting it unless an owner or admin", async () => {
    const { owner, member, page } = await setup();
    const thread = id("t");
    const comment = id("c");
    await upload(owner, [newThread(thread, page), newComment(comment, thread)]);
    expect(statuses(await upload(member, [{ op: "PATCH", table: "comment", id: comment, data: { body: text("mine now") } }]))).toEqual(["rejected:forbidden"]);
    expect(statuses(await upload(member, [{ op: "DELETE", table: "comment", id: comment }]))).toEqual(["rejected:forbidden"]);
    expect(statuses(await upload(member, [{ op: "DELETE", table: "comment_thread", id: thread }]))).toEqual(["rejected:forbidden"]);
  });

  it.each([
    ["a body of another schema", { body: JSON.stringify({ type: "doc", content: [{ type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "x" }] }] }) }],
    ["an empty body", { body: JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] }) }],
    ["a body that isn't JSON", { body: "{nope" }],
    ["a javascript link", { body: JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] }] }] }) }],
    ["a column it can't write", { body: text("x"), resolved_at: "x" }],
  ])("refuses a comment with %s", async (_name, data) => {
    const { member, page } = await setup();
    const thread = id("t");
    await upload(member, [newThread(thread, page)]);
    expect(statuses(await upload(member, [{ op: "PUT", table: "comment", id: id("c"), data: { thread_id: thread, ...data } }]))).toEqual(["rejected:invalid"]);
  });

  it.each([
    ["no page", { page_id: undefined }],
    ["a blank block id", { block_id: " " }],
    ["one end of a range", { anchor_end: null }],
    ["an anchor too long", { anchor_start: "A".repeat(1025) }],
    ["a quote too long", { quote: "q".repeat(501) }],
    ["a resolved new thread", { resolved_at: "2026-01-01T00:00:00Z" }],
    ["a column it can't write", { position: "a" }],
  ])("refuses a thread with %s", async (_name, extra) => {
    const { member, page } = await setup();
    expect(statuses(await upload(member, [newThread(id("t"), page, extra)]))).toEqual(["rejected:invalid"]);
  });

  it("refuses a thread or comment id already in use, a thread that isn't there, and anything on a page in the trash", async () => {
    const { member, page } = await setup();
    const thread = id("t");
    const comment = id("c");
    await upload(member, [newThread(thread, page), newComment(comment, thread)]);
    expect(statuses(await upload(member, [newThread(thread, page), newComment(comment, thread), newComment(id("c"), "t_nope")]))).toEqual(["rejected:invalid", "rejected:invalid", "rejected:not_found"]);
    await upload(member, [{ op: "PATCH", table: "page", id: page, data: { trashed_at: "2026-12-11T00:00:00Z" } }]);
    expect(await upload(member, [newComment(id("c"), thread)])).toMatchObject([{ status: "rejected:forbidden", reason: "the page is in the trash" }]);
    expect(await rows("SELECT count(*)::int AS n FROM app.comment WHERE thread_id = $1", [thread])).toEqual([{ n: 1 }]);
  });

  it("refuses a comment's thread changing, and a thread's anchor moving", async () => {
    const { member, page } = await setup();
    const thread = id("t");
    const comment = id("c");
    await upload(member, [newThread(thread, page), newComment(comment, thread)]);
    expect(statuses(await upload(member, [{ op: "PATCH", table: "comment", id: comment, data: { thread_id: "t_other" } }, { op: "PATCH", table: "comment_thread", id: thread, data: { block_id: "b_2" } }]))).toEqual([
      "rejected:invalid",
      "rejected:invalid",
    ]);
  });
});

describe("edge cases", () => {
  it("takes a thread on a whole block, with no range and no quote", async () => {
    const { member, page } = await setup();
    const thread = id("t");
    expect(statuses(await upload(member, [newThread(thread, page, { anchor_start: null, anchor_end: null, quote: null })]))).toEqual(["applied"]);
    expect(await rows("SELECT anchor_start, anchor_end, quote FROM app.comment_thread WHERE id = $1", [thread])).toEqual([{ anchor_start: null, anchor_end: null, quote: "" }]);
  });

  it("ignores the columns the server keeps, as a device sends them back, and a patch that changes nothing", async () => {
    const { member, owner, page } = await setup();
    const thread = id("t");
    const comment = id("c");
    const sent = { workspace_id: "w_x", created_by: owner, created_at: "2000-01-01", resolved_by: owner };
    expect(statuses(await upload(member, [newThread(thread, page, sent), { ...newComment(comment, thread), data: { thread_id: thread, body: text("x"), author_id: owner, page_id: "p_x", edited_at: null } }]))).toEqual(["applied", "applied"]);
    expect(await rows("SELECT created_by FROM app.comment_thread WHERE id = $1", [thread])).toEqual([{ created_by: member }]);
    expect(await rows("SELECT author_id, page_id FROM app.comment WHERE id = $1", [comment])).toEqual([{ author_id: member, page_id: page }]);
    expect(statuses(await upload(member, [{ op: "PATCH", table: "comment", id: comment, data: {} }, { op: "PATCH", table: "comment_thread", id: thread, data: {} }]))).toEqual(["applied", "applied"]);
    expect(await rows("SELECT edited_at FROM app.comment WHERE id = $1", [comment])).toEqual([{ edited_at: null }]);
  });

  it("keeps the first resolver when a thread is resolved twice", async () => {
    const { member, owner, page } = await setup();
    const thread = id("t");
    await upload(member, [newThread(thread, page)]);
    await upload(member, [{ op: "PATCH", table: "comment_thread", id: thread, data: { resolved_at: "x" } }]);
    await upload(owner, [{ op: "PATCH", table: "comment_thread", id: thread, data: { resolved_at: "y" } }]);
    expect(await rows("SELECT resolved_by FROM app.comment_thread WHERE id = $1", [thread])).toEqual([{ resolved_by: member }]);
  });

  it("takes a comment of only a mention, and Unicode text", async () => {
    const { member, page } = await setup();
    const thread = id("t");
    const mention = JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "mention", attrs: { kind: "user", targetId: member } }] }] });
    expect(statuses(await upload(member, [newThread(thread, page, { quote: "日本語 👋🏽" }), newComment(id("c"), thread, mention), newComment(id("c"), thread, text("café ✓"))]))).toEqual(["applied", "applied", "applied"]);
  });

  it("stops a thread at MAX_COMMENTS_PER_THREAD comments and a page at MAX_THREADS_PER_PAGE threads", async () => {
    const { member, page, ws } = await setup();
    const thread = id("t");
    await upload(member, [newThread(thread, page)]);
    await pool.query(
      "INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, author_id, body) SELECT $1 || g, $1, $2, $3, 'workspace', $4, $5::jsonb FROM generate_series(1, $6::int) g",
      [thread, page, ws, member, text("x"), MAX_COMMENTS_PER_THREAD],
    );
    expect(statuses(await upload(member, [newComment(id("c"), thread)]))).toEqual(["rejected:too_large"]);
    await pool.query(
      "INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id) SELECT $1 || g, $2, $3, 'workspace', 'b' FROM generate_series(1, $4::int) g",
      [`${thread}x`, page, ws, MAX_THREADS_PER_PAGE - 1],
    );
    expect(statuses(await upload(member, [newThread(id("t"), page)]))).toEqual(["rejected:too_large"]);
  });

  it("skips a comment whose thread was refused earlier in the same upload", async () => {
    const { owner, page, ws } = await setup();
    const viewer = await person(ws, "guest");
    await upload(owner, [share(viewer, page, "view")]);
    const thread = id("t");
    expect(statuses(await upload(viewer, [newThread(thread, page), newComment(id("c"), thread)]))).toEqual(["rejected:forbidden", "rejected:not_found"]);
  });
});
