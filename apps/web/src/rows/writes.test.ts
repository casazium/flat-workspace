import type { PowerSyncDatabase } from "@powersync/node";
import { FIRST_KEY } from "@workspace/schema/order";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queueDb } from "./queue-testing.ts";
import { dismissUnsaved, memberWrites, metadata, pageWrites, randomId, readQueue, recordUnsaved, shareId, shareWrites, type Unsaved } from "./writes.ts";

/** Page writes on PowerSync's real queue (M2 PR 10b): what each write queues, with what metadata, and nothing else. */
let q: Awaited<ReturnType<typeof queueDb>>;
let db: PowerSyncDatabase;
beforeEach(async () => {
  q = await queueDb();
  db = q.db;
});
afterEach(async () => q.close());

/** Every queued change, oldest first, as the upload will read them; and empties the queue. */
async function queued() {
  const out: Array<{ op: string; table: string; id: string; data: unknown; metadata: unknown }> = [];
  for (let tx = await db.getNextCrudTransaction(); tx !== null; tx = await db.getNextCrudTransaction()) {
    for (const c of tx.crud) out.push({ op: c.op, table: c.table, id: c.id, data: c.opData, metadata: c.metadata === undefined ? undefined : JSON.parse(c.metadata) });
    await tx.complete();
  }
  return out;
}
let ids = 0;
const options = { now: () => 1_765_000_000_000, newId: (prefix: string) => `${prefix}_${++ids}` };
const writes = () => pageWrites(db, options);
const queue = () => readQueue((sql, params) => db.getAll(sql, params));
/** A page as the server sent it: written, then taken off the queue. */
async function serverPage(id: string, over: Record<string, string | null> = {}) {
  const row = { workspace_id: "w_1", parent_id: null, scope: "workspace", title: "T", sort_key: "a0000", trashed_at: null, ...over };
  await db.execute(`INSERT INTO page (id, ${Object.keys(row).join(", ")}) VALUES (?, ${Object.keys(row).map(() => "?").join(", ")})`, [id, ...Object.values(row)]);
  await q.drain();
}
/** A membership as the server sent it, keyed `user:workspace`. */
async function serverMember(userId: string, role = "member", workspaceId = "w_1") {
  await db.execute("INSERT INTO workspace_member (id, workspace_id, user_id, role) VALUES (?, ?, ?, ?)", [`${userId}:${workspaceId}`, workspaceId, userId, role]);
  await q.drain();
}
const members = () => memberWrites(db, options);
const refusal = (over: Partial<Unsaved> = {}): Unsaved => ({ id: "o_9", table: "page", rowId: "p_1", op: "PATCH", data: { title: "x" }, status: "rejected:forbidden", reason: "no", at: "2026-12-08T00:00:00.000Z", ...over });

describe("positive", () => {
  it("queues a new page with its workspace, scope, empty title and next sort key, and an opId and time in its metadata", async () => {
    await serverPage("p_a", { sort_key: "a0005" });
    await serverPage("p_b", { sort_key: "a0002" });
    const id = await writes().create("w_1", null);
    expect(await queued()).toEqual([
      { op: "PUT", table: "page", id, data: { workspace_id: "w_1", scope: "workspace", title: "", sort_key: "a0006" }, metadata: { opId: expect.stringMatching(/^o_/), createdAt: 1_765_000_000_000 } },
    ]);
    // The server decides who made it; the device leaves it empty and doesn't send it.
    expect(await db.getAll("SELECT created_by AS createdBy FROM page WHERE id = ?", [id])).toEqual([{ createdBy: null }]);
  });

  it("puts a new top-level page in the Private section when asked, and a subpage of a Private page there too (M2 PR 10c)", async () => {
    const w = writes();
    const top = await w.create("w_1", null, "private");
    await q.drain();
    const sub = await w.create("w_1", top);
    expect(await db.getAll("SELECT id, scope FROM page ORDER BY id")).toEqual([
      { id: top, scope: "private" },
      { id: sub, scope: "private" },
    ]);
    expect((await queued()).map((c) => c.data)).toEqual([{ workspace_id: "w_1", parent_id: top, scope: "private", title: "", sort_key: FIRST_KEY }]);
  });

  it("puts a page inside another after its last child, trashed ones included, as the server would", async () => {
    await serverPage("p_a");
    await serverPage("p_child", { parent_id: "p_a", sort_key: "a0003", trashed_at: "2026-12-01T00:00:00Z" });
    const id = await writes().create("w_1", "p_a");
    const [change] = await queued();
    expect(change).toMatchObject({ op: "PUT", id, data: { parent_id: "p_a", sort_key: "a0004" } });
  });

  it("queues a rename, a trash and a restore as PATCHes of only the changed column, each with its own opId", async () => {
    await serverPage("p_a");
    const w = writes();
    await w.rename("p_a", "Plan");
    await w.trash("p_a");
    await w.restore("p_a");
    const changes = await queued();
    expect(changes.map(({ op, id, data }) => ({ op, id, data }))).toEqual([
      { op: "PATCH", id: "p_a", data: { title: "Plan" } },
      { op: "PATCH", id: "p_a", data: { trashed_at: "2025-12-06T05:46:40.000Z" } },
      { op: "PATCH", id: "p_a", data: { trashed_at: null } },
    ]);
    expect(new Set(changes.map((c) => (c.metadata as { opId: string }).opId)).size).toBe(3);
  });

  it("knows which new pages haven't reached the server, and how many changes wait", async () => {
    await serverPage("p_a");
    const w = writes();
    const made = await w.create("w_1", null);
    await w.rename("p_a", "Renamed");
    expect(await queue().creating()).toEqual(new Set([made]));
    expect(await queue().unsent()).toBe(2);
    await queued();
    expect(await queue().creating()).toEqual(new Set());
    expect(await queue().unsent()).toBe(0);
  });

  it("keeps refused changes on the device only, lists them oldest first, and dismisses one", async () => {
    const execute = (sql: string, params?: unknown[]) => db.execute(sql, params);
    await recordUnsaved(execute, [refusal({ id: "o_2", at: "2026-12-08T02:00:00.000Z" }), refusal({ id: "o_1", at: "2026-12-08T01:00:00.000Z", data: { title: "é 🧪" } })]);
    expect((await queue().unsaved()).map((u) => [u.id, u.data])).toEqual([
      ["o_1", { title: "é 🧪" }],
      ["o_2", { title: "x" }],
    ]);
    // The list is the device's own: recording it queues nothing for the server.
    expect(await queue().unsent()).toBe(0);
    await dismissUnsaved(execute, "o_1");
    expect((await queue().unsaved()).map((u) => u.id)).toEqual(["o_2"]);
  });
});

describe("positive, members (M2 PR 11a)", () => {
  it("queues a role change as a PATCH of the role alone, and a removal as a DELETE, each with its own opId", async () => {
    await serverMember("u_2");
    await serverMember("u_3", "guest");
    await members().setRole("u_2:w_1", "admin");
    await members().remove("u_3:w_1");
    const meta = { opId: expect.stringMatching(/^o_/), createdAt: 1_765_000_000_000 };
    const out = await queued();
    expect(out).toEqual([
      { op: "PATCH", table: "workspace_member", id: "u_2:w_1", data: { role: "admin" }, metadata: meta },
      { op: "DELETE", table: "workspace_member", id: "u_3:w_1", data: undefined, metadata: meta },
    ]);
    expect((out[0]!.metadata as { opId: string }).opId).not.toBe((out[1]!.metadata as { opId: string }).opId);
    // The device shows each change at once; the server's answer replaces it at the next sync.
    expect(await db.getAll("SELECT id, role FROM workspace_member ORDER BY id")).toEqual([{ id: "u_2:w_1", role: "admin" }]);
  });
});

describe("negative", () => {
  it("queues nothing for a membership the device doesn't hold, or a role someone already has", async () => {
    await serverMember("u_2", "admin");
    await members().setRole("u_9:w_1", "owner");
    await members().remove("u_9:w_1");
    await members().setRole("u_2:w_1", "admin");
    expect(await queued()).toEqual([]);
  });

  it("keeps a subpage in its parent's section whatever is asked, as the server requires (M2 PR 10c)", async () => {
    await serverPage("p_w");
    await serverPage("p_mine", { scope: "private" });
    const w = writes();
    await w.create("w_1", "p_w", "private");
    await w.create("w_1", "p_mine", "workspace");
    expect((await queued()).map((c) => (c.data as { scope: string }).scope)).toEqual(["workspace", "private"]);
  });

  it("queues nothing for a change to a page the device doesn't hold, or a rename to the same title", async () => {
    await serverPage("p_a", { title: "Same" });
    const w = writes();
    await w.rename("p_missing", "x");
    await w.trash("p_missing");
    await w.rename("p_a", "Same");
    expect(await queued()).toEqual([]);
  });

  it("makes no page, and queues nothing, when the last sibling's sort key isn't one", async () => {
    await serverPage("p_bad", { sort_key: "not a key!" });
    await expect(writes().create("w_1", null)).rejects.toThrow(RangeError);
    expect(await db.getAll("SELECT id FROM page")).toEqual([{ id: "p_bad" }]);
    expect(await queued()).toEqual([]);
  });

  it("reads a damaged list entry's data as empty rather than failing the list", async () => {
    await db.execute("INSERT INTO unsaved (id, row_table, row_id, op, data, status, reason, at) VALUES ('o_1', 'page', 'p_1', 'PATCH', 'not json', 'expired', NULL, 'a'), ('o_2', 'page', 'p_1', 'PATCH', '[1]', 'expired', NULL, 'b'), ('o_3', 'page', 'p_1', 'PATCH', NULL, 'expired', NULL, 'c')");
    expect((await queue().unsaved()).map((u) => u.data)).toEqual([{}, {}, {}]);
  });
});

describe("edge cases", () => {
  it("queues a role change then a removal of the same person in order, and a second removal not at all", async () => {
    await serverMember("u_2");
    const m = members();
    await m.setRole("u_2:w_1", "guest");
    await m.remove("u_2:w_1");
    await m.remove("u_2:w_1");
    expect((await queued()).map((c) => [c.op, c.data])).toEqual([
      ["PATCH", { role: "guest" }],
      ["DELETE", undefined],
    ]);
  });

  it("puts a subpage whose parent the device doesn't hold in the section asked for, and orders both sections' top-level pages as one", async () => {
    await serverPage("p_w", { sort_key: "a0003" });
    await serverPage("p_mine", { scope: "private", sort_key: "a0007" });
    const w = writes();
    await w.create("w_1", "p_elsewhere", "private");
    await w.create("w_1", null, "workspace");
    await w.create("w_1", null, "private");
    expect((await queued()).map((c) => c.data)).toEqual([
      { workspace_id: "w_1", parent_id: "p_elsewhere", scope: "private", title: "", sort_key: FIRST_KEY },
      { workspace_id: "w_1", scope: "workspace", title: "", sort_key: "a0008" },
      { workspace_id: "w_1", scope: "private", title: "", sort_key: "a0009" },
    ]);
  });

  it("starts a parent's first child at the first key, and keeps workspaces' and parents' keys apart", async () => {
    await serverPage("p_a", { sort_key: "a0009" });
    await serverPage("p_other", { workspace_id: "w_2", sort_key: "zzzz" });
    const w = writes();
    await w.create("w_1", "p_a");
    await w.create("w_2", null);
    const [inside, other] = await queued();
    expect(inside!.data).toMatchObject({ parent_id: "p_a", sort_key: FIRST_KEY });
    expect(other!.data).toMatchObject({ workspace_id: "w_2", sort_key: "zzzz1" });
  });

  it("gives back-to-back creates increasing keys, and keeps Unicode, empty and 2,000-character titles as they are", async () => {
    const w = writes();
    const a = await w.create("w_1", null);
    const b = await w.create("w_1", null);
    await w.rename(a, "  ");
    await w.rename(b, "日本語 🧪".repeat(250));
    const changes = await queued();
    const keys = changes.filter((c) => c.op === "PUT").map((c) => (c.data as { sort_key: string }).sort_key);
    expect(keys).toEqual([FIRST_KEY, "a0001"]);
    expect(changes.filter((c) => c.op === "PATCH").map((c) => (c.data as { title: string }).title)).toEqual(["  ", "日本語 🧪".repeat(250)]);
  });

  it("records a change refused twice (its upload retried) once, as the latest", async () => {
    const execute = (sql: string, params?: unknown[]) => db.execute(sql, params);
    await recordUnsaved(execute, [refusal({ status: "rejected:forbidden" })]);
    await recordUnsaved(execute, [refusal({ status: "skipped:dependency" })]);
    await recordUnsaved(execute, []);
    expect((await queue().unsaved()).map((u) => u.status)).toEqual(["skipped:dependency"]);
    await dismissUnsaved(execute, "o_missing");
    expect(await queue().unsaved()).toHaveLength(1);
  });

  it("makes ids the server takes: a prefix and 16 base64url characters, from all of the random bytes", () => {
    // Base64's "+" and "/" become "-" and "_": twelve 0xff bytes are sixteen "/", and 0xfbfbfb is "+/v7".
    expect(randomId("p", () => new Uint8Array(12).fill(255))).toBe("p_________________");
    expect(randomId("o", () => new Uint8Array(12).fill(0xfb))).toBe("o_-_v7-_v7-_v7-_v7");
    expect(randomId("o", () => new Uint8Array(12))).toBe("o_AAAAAAAAAAAAAAAA");
    const made = new Set(Array.from({ length: 1_000 }, () => randomId("p")));
    expect(made.size).toBe(1_000);
    for (const id of made) expect(id).toMatch(/^p_[A-Za-z0-9_-]{16}$/);
    expect(metadata("o_1", 0)).toBe('{"opId":"o_1","createdAt":0}');
  });
});

/** Share writes (M2 PR 11b): a new share is a PUT, a level change a PATCH of the level alone, and stopping a DELETE. */
const shares = () => shareWrites(db, options);
const held = () => db.getAll("SELECT id, page_id, user_id, level FROM page_share ORDER BY id");
async function serverShare(pageId: string, userId: string, level = "view") {
  await db.execute("INSERT INTO page_share (id, page_id, user_id, level) VALUES (?, ?, ?, ?)", [shareId(pageId, userId), pageId, userId, level]);
  await q.drain();
}
const meta = () => ({ opId: expect.stringMatching(/^o_/), createdAt: 1_765_000_000_000 });

describe("positive, shares (M2 PR 11b)", () => {
  it("queues a new share as a PUT of the page, person and level, under the id the server keys it by", async () => {
    await shares().set("p_1", "u_g", "view");
    expect(await queued()).toEqual([{ op: "PUT", table: "page_share", id: "u_g:p_1", data: { page_id: "p_1", user_id: "u_g", level: "view" }, metadata: meta() }]);
    expect(await held()).toEqual([{ id: "u_g:p_1", page_id: "p_1", user_id: "u_g", level: "view" }]);
  });

  it("queues a level change as a PATCH of the level alone, and stopping as a DELETE that takes the row off the device", async () => {
    await serverShare("p_1", "u_g");
    await serverShare("p_2", "u_g", "edit");
    await shares().set("p_1", "u_g", "edit");
    await shares().remove("p_2", "u_g");
    expect(await queued()).toEqual([
      { op: "PATCH", table: "page_share", id: "u_g:p_1", data: { level: "edit" }, metadata: meta() },
      { op: "DELETE", table: "page_share", id: "u_g:p_2", data: undefined, metadata: meta() },
    ]);
    expect(await held()).toEqual([{ id: "u_g:p_1", page_id: "p_1", user_id: "u_g", level: "edit" }]);
  });
});

describe("negative, shares", () => {
  it("queues nothing for stopping a share the device doesn't hold, or for the level a share already has", async () => {
    await serverShare("p_1", "u_g", "edit");
    await shares().remove("p_9", "u_g");
    await shares().set("p_1", "u_g", "edit");
    expect(await queued()).toEqual([]);
    expect(await held()).toEqual([{ id: "u_g:p_1", page_id: "p_1", user_id: "u_g", level: "edit" }]);
  });
});

describe("edge cases, shares", () => {
  it("gives every write its own opId, and a share made, changed and stopped offline queues all three in order", async () => {
    const s = shares();
    await s.set("p_1", "u_g", "view");
    await s.set("p_1", "u_g", "edit");
    await s.remove("p_1", "u_g");
    const out = await queued();
    expect(out.map((c) => [c.op, c.id])).toEqual([
      ["PUT", "u_g:p_1"],
      ["PATCH", "u_g:p_1"],
      ["DELETE", "u_g:p_1"],
    ]);
    expect(new Set(out.map((c) => (c.metadata as { opId: string }).opId)).size).toBe(3);
    expect(await held()).toEqual([]);
  });

  it("shares again after stopping, as a new PUT, and keys ids with colons by the first one", async () => {
    await serverShare("p_1", "u_g");
    await shares().remove("p_1", "u_g");
    await shares().set("p_1", "u_g", "edit");
    expect((await queued()).map((c) => [c.op, c.data])).toEqual([
      ["DELETE", undefined],
      ["PUT", { page_id: "p_1", user_id: "u_g", level: "edit" }],
    ]);
    expect(shareId("p:x", "u_g")).toBe("u_g:p:x");
  });
});
