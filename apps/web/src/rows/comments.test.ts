import { describe, expect, it } from "vitest";
import { commentWrites } from "./comments.ts";
import { sqliteRows } from "./testing.ts";

const body = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const ANCHOR = { blockId: "b_1", start: "AAA=", end: "BBB=", quote: "the text" };

function setup() {
  const rows = sqliteRows();
  rows.put("page", { id: "p_1", workspace_id: "w_1", parent_id: null, scope: "workspace", kind: "page", title: "Plan", icon: null, sort_key: "a", trashed_at: null, created_by: "u_1" });
  return rows;
}

describe("positive", () => {
  it("starts a thread with its first comment, queued thread first, and reads it back", async () => {
    const rows = setup();
    const thread = await rows.commentWrites.start("p_1", "w_1", ANCHOR, body("Looks good"), "u_1");
    expect(rows.queue.map((q) => [q.op, q.table])).toEqual([
      ["PUT", "comment_thread"],
      ["PUT", "comment"],
    ]);
    const [read] = await rows.threads("p_1");
    expect(read).toMatchObject({ id: thread, pageId: "p_1", blockId: "b_1", start: "AAA=", end: "BBB=", quote: "the text", resolvedAt: null });
    expect(read!.comments).toEqual([expect.objectContaining({ threadId: thread, body: body("Looks good"), editedAt: null, authorId: "u_1" })]);
  });

  it("replies, edits, resolves and reopens, each queued for the server", async () => {
    const rows = setup();
    const thread = await rows.commentWrites.start("p_1", "w_1", ANCHOR, body("First"), "u_1");
    const reply = await rows.commentWrites.reply(thread, body("Second"), "u_1");
    await rows.commentWrites.edit(reply, body("Second, edited"));
    await rows.commentWrites.resolve(thread, true);
    let [read] = await rows.threads("p_1");
    // Two comments made in one millisecond tie on created_at; find the reply by its id.
    const edited = read!.comments.find((c) => c.id === reply)!;
    expect(edited.body).toEqual(body("Second, edited"));
    expect(edited.editedAt).not.toBeNull();
    expect(read!.comments.find((c) => c.id !== reply)!.editedAt).toBeNull();
    expect(read!.resolvedAt).not.toBeNull();
    await rows.commentWrites.resolve(thread, false);
    [read] = await rows.threads("p_1");
    expect(read!.resolvedAt).toBeNull();
    expect(rows.queue.map((q) => `${q.op} ${q.table}`)).toEqual(["PUT comment_thread", "PUT comment", "PUT comment", "PATCH comment", "PATCH comment_thread", "PATCH comment_thread"]);
  });

  it("deletes a comment on its own, the last one this device knows of included: someone may have just replied", async () => {
    const rows = setup();
    const thread = await rows.commentWrites.start("p_1", "w_1", ANCHOR, body("First"), "u_1");
    const reply = await rows.commentWrites.reply(thread, body("Second"), "u_1");
    rows.deliver();
    await rows.commentWrites.remove(reply);
    expect(rows.queue).toEqual([{ op: "DELETE", id: reply, table: "comment" }]);
    const first = (await rows.threads("p_1"))[0]!.comments[0]!.id;
    await rows.commentWrites.remove(first);
    expect(rows.queue.at(-1)).toEqual({ op: "DELETE", id: first, table: "comment" });
    expect(await rows.threads("p_1")).toEqual([]);
  });

  it("reads synced threads and comments, a guest's copies included, oldest first", async () => {
    const rows = setup();
    rows.put("comment_thread", { id: "t_2", page_id: "p_1", workspace_id: "w_1", block_id: "b", anchor_start: null, anchor_end: null, quote: "", resolved_at: null, resolved_by: null, created_by: "u_2", created_at: "2026-12-02" });
    rows.put("comment_thread", { id: "t_1", page_id: "p_1", workspace_id: "w_1", block_id: "b", anchor_start: null, anchor_end: null, quote: "", resolved_at: null, resolved_by: null, created_by: "u_1", created_at: "2026-12-01" });
    for (const [id, thread, at] of [["c_3", "t_2", "2026-12-03"], ["c_1", "t_1", "2026-12-01"], ["c_2", "t_1", "2026-12-02"]] as const) {
      rows.put("comment", { id, thread_id: thread, page_id: "p_1", workspace_id: "w_1", author_id: "u_1", body: JSON.stringify(body(id)), edited_at: null, created_at: at });
    }
    expect((await rows.threads("p_1")).map((t) => [t.id, t.comments.map((c) => c.id)])).toEqual([
      ["t_1", ["c_1", "c_2"]],
      ["t_2", ["c_3"]],
    ]);
  });
});

describe("negative", () => {
  it("refuses to reply in, resolve or edit what isn't on the device", async () => {
    const rows = setup();
    await expect(rows.commentWrites.reply("t_nope", body("x"), "u_1")).rejects.toThrow("This thread isn't on this device.");
    await expect(rows.commentWrites.resolve("t_nope", true)).rejects.toThrow("This thread isn't on this device.");
    await expect(rows.commentWrites.edit("c_nope", body("x"))).rejects.toThrow("This comment isn't on this device.");
    expect(rows.queue).toEqual([]);
  });

  it("deleting a comment that isn't there changes nothing", async () => {
    const rows = setup();
    await rows.commentWrites.remove("c_nope");
    expect(rows.queue).toEqual([]);
  });

  it("reads a body that isn't a JSON object as no body", async () => {
    const rows = setup();
    rows.put("comment_thread", { id: "t_1", page_id: "p_1", workspace_id: "w_1", block_id: "b", anchor_start: null, anchor_end: null, quote: null, resolved_at: null, resolved_by: null, created_by: null, created_at: "2026-12-01" });
    for (const [id, text] of [["c_1", "{nope"], ["c_2", "[1]"], ["c_3", "null"]] as const) {
      rows.put("comment", { id, thread_id: "t_1", page_id: "p_1", workspace_id: "w_1", author_id: null, body: text, edited_at: null, created_at: `2026-12-0${id.at(-1)}` });
    }
    const [read] = await rows.threads("p_1");
    expect(read!.comments.map((c) => c.body)).toEqual([null, null, null]);
    expect(read!.quote).toBe("");
  });
});

describe("edge cases", () => {
  it("hides a thread with no comments, and threads on other pages", async () => {
    const rows = setup();
    rows.put("comment_thread", { id: "t_1", page_id: "p_1", workspace_id: "w_1", block_id: "b", anchor_start: null, anchor_end: null, quote: "", resolved_at: null, resolved_by: null, created_by: null, created_at: "2026-12-01" });
    await rows.commentWrites.start("p_2", "w_1", ANCHOR, body("elsewhere"), "u_1");
    expect(await rows.threads("p_1")).toEqual([]);
    expect(await rows.threads("p_2")).toHaveLength(1);
  });

  it("stamps each write with its own op id and the device's clock", async () => {
    const writes: Array<[string, unknown[]]> = [];
    let n = 0;
    const w = commentWrites(
      { writeTransaction: (work) => work({ execute: async (sql, params = []) => void writes.push([sql, params]), getAll: async <T,>() => [{ pageId: "p", workspaceId: "w", threadId: "t", others: 1 }] as T[] }) },
      { now: () => Date.UTC(2026, 11, 11), newId: (prefix) => `${prefix}_${++n}` },
    );
    await w.start("p", "w", { ...ANCHOR, start: null, end: null }, body("x"), "u_9");
    await w.reply("t", body("y"), "u_9");
    expect(writes.map(([, params]) => params.at(-1))).toEqual([JSON.stringify({ opId: "o_2", createdAt: Date.UTC(2026, 11, 11) }), JSON.stringify({ opId: "o_4", createdAt: Date.UTC(2026, 11, 11) }), JSON.stringify({ opId: "o_6", createdAt: Date.UTC(2026, 11, 11) })]);
    expect(writes[0]![1].slice(0, 6)).toEqual(["t_1", "p", "w", "b_1", null, null]);
    expect(writes[0]![1].slice(7, 9)).toEqual(["u_9", "2026-12-11T00:00:00.000Z"]);
    expect(writes[1]![1].slice(4, 5)).toEqual(["u_9"]);
  });

  it("keeps Unicode in a body and a quote", async () => {
    const rows = setup();
    await rows.commentWrites.start("p_1", "w_1", { ...ANCHOR, quote: "日本語 👋🏽" }, body("café ✓"), "u_1");
    const [read] = await rows.threads("p_1");
    expect(read!.quote).toBe("日本語 👋🏽");
    expect(read!.comments[0]!.body).toEqual(body("café ✓"));
  });
});
