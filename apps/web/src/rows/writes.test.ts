import type { PowerSyncDatabase } from "@powersync/node";
import { FIRST_KEY } from "@workspace/schema/order";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queueDb } from "./queue-testing.ts";
import { dismissUnsaved, memberWrites, metadata, pageWrites, randomId, readQueue, recordUnsaved, lostEntries, shareId, shareWrites, WAITING_MAX, type Unsaved } from "./writes.ts";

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
const writes = () => pageWrites(db, { ...options, userId: "u_me" });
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
      { op: "PUT", table: "page", id, data: { workspace_id: "w_1", scope: "workspace", title: "", sort_key: "a0006", created_by: "u_me" }, metadata: { opId: expect.stringMatching(/^o_/), createdAt: 1_765_000_000_000 } },
    ]);
    // Off the queue and not yet back from the server, it is still known as this person's (decision 0134).
    expect(await db.getAll("SELECT created_by AS createdBy FROM page WHERE id = ?", [id])).toEqual([{ createdBy: "u_me" }]);
    expect(await queue().creating()).toEqual(new Set());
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
    expect((await queued()).map((c) => c.data)).toEqual([{ workspace_id: "w_1", parent_id: top, scope: "private", title: "", sort_key: FIRST_KEY, created_by: "u_me" }]);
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

  it("says when a page put back had gone, by the server's time once that is here", async () => {
    await serverPage("p_a");
    const w = writes();
    await w.trash("p_a");
    expect(await w.restore("p_a")).toBe("2025-12-06T05:46:40.000Z");
    await serverPage("p_b", { trashed_at: "2025-12-06T05:46:41.480Z" });
    expect(await w.restore("p_b")).toBe("2025-12-06T05:46:41.480Z");
    await serverGuestRow("p_s", { trashed_at: "2025-12-01T00:00:00Z" });
    expect(await w.restore("p_s")).toBe("2025-12-01T00:00:00Z");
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

  it("knows which pages out of the trash the server hasn't heard of, not those trashed, renamed or new", async () => {
    await serverPage("p_a", { trashed_at: "2025-12-01T00:00:00Z" });
    await serverPage("p_b");
    const w = writes();
    await w.create("w_1", null);
    await w.trash("p_b");
    await w.rename("p_b", "Renamed");
    expect(await queue().restoring()).toEqual(new Set());
    await w.restore("p_a");
    expect(await queue().restoring()).toEqual(new Set(["p_a"]));
    await queued();
    expect(await queue().restoring()).toEqual(new Set());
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

describe("positive, what is waiting (M1b PR 1)", () => {
  it("lists the first changes in the upload queue as the couldn't-save list has them, named, and counts them all", async () => {
    await db.execute("INSERT INTO page (id, workspace_id, title, sort_key, _metadata) VALUES ('p_w', 'w', 'One', 'a', '{}')");
    await db.execute("UPDATE page SET title = 'Two', _metadata = '{}' WHERE id = 'p_w'");
    await db.execute("INSERT INTO row_values (id, workspace_id, cells, _metadata) VALUES ('p_w', 'w', '{}', '{}')");
    await db.execute("UPDATE page SET _deleted = TRUE, _metadata = '{}' WHERE id = 'p_w'");
    const [made, renamed, cells, gone] = await queue().waiting();
    expect(made).toMatchObject({ table: "page", rowId: "p_w", op: "PUT", data: { title: "One" }, status: "waiting", reason: null });
    expect(renamed).toMatchObject({ op: "PATCH", data: { title: "Two" } });
    expect(cells).toMatchObject({ table: "row_values", op: "PUT" });
    expect(cells!.name).toBeUndefined();
    expect(gone).toMatchObject({ op: "DELETE", data: {} });
    for (let i = 0; i < WAITING_MAX; i++) await db.execute("INSERT INTO page (id, workspace_id, title, sort_key, _metadata) VALUES (?, 'w', 'More', 'a', '{}')", [`p_w${i}`]);
    expect(await queue().waiting()).toHaveLength(WAITING_MAX);
    expect((await queue().waiting())[0]!.data["title"]).toBe("One");
    expect(await queue().unsent()).toBe(WAITING_MAX + 4);
  });
});

describe("negative", () => {
  it("has no time for a page that wasn't in the trash or isn't on the device, and queues nothing", async () => {
    await serverPage("p_a");
    expect(await writes().restore("p_a")).toBeNull();
    expect(await writes().restore("p_missing")).toBeNull();
    expect(await queue().unsent()).toBe(0);
  });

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
      { workspace_id: "w_1", parent_id: "p_elsewhere", scope: "private", title: "", sort_key: FIRST_KEY, created_by: "u_me" },
      { workspace_id: "w_1", scope: "workspace", title: "", sort_key: "a0008", created_by: "u_me" },
      { workspace_id: "w_1", scope: "private", title: "", sort_key: "a0009", created_by: "u_me" },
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
    // The same page found gone twice is one entry, and one without a title says so by leaving it out.
    const at = new Date("2026-12-26T10:00:00Z");
    await recordUnsaved(execute, lostEntries([{ pageId: "p_x", title: "Plan" }, { pageId: "p_y", title: null }], at));
    await recordUnsaved(execute, lostEntries([{ pageId: "p_x", title: "Plan" }], at));
    const lost = (await queue().unsaved()).filter((u) => u.table === "page_body");
    expect(lost.map((u) => [u.id, u.rowId, u.data, u.status, u.at])).toEqual([
      ["lost:p_x", "p_x", { title: "Plan" }, "lost", "2026-12-26T10:00:00.000Z"],
      ["lost:p_y", "p_y", {}, "lost", "2026-12-26T10:00:00.000Z"],
    ]);
    for (const u of lost) await dismissUnsaved(execute, u.id);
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

/** Moving pages (M2 PR 11c): the page's parent, sort key and, between sections, scope; shares stopped on the way into Private. */
const pageOps = async () => (await queued()).map(({ op, table, id, data }) => ({ op, table, id, data }));
const placeOf = (id: string) => db.getAll("SELECT parent_id AS parentId, scope, sort_key AS sortKey FROM page WHERE id = ?", [id]);

describe("positive, moves (M2 PR 11c)", () => {
  it("moves a page inside another, last among its pages, as a PATCH of the parent and sort key alone", async () => {
    await serverPage("p_a");
    await serverPage("p_b");
    await serverPage("p_kid", { parent_id: "p_b", sort_key: "a0004" });
    await writes().move("p_a", "p_b");
    expect(await pageOps()).toEqual([{ op: "PATCH", table: "page", id: "p_a", data: { parent_id: "p_b", sort_key: "a0005" } }]);
    expect(await placeOf("p_a")).toEqual([{ parentId: "p_b", scope: "workspace", sortKey: "a0005" }]);
  });

  it("moves a page to the top, sending its empty parent, after the last top-level page of either section", async () => {
    await serverPage("p_a", { sort_key: "a0001" });
    await serverPage("p_mine", { scope: "private", sort_key: "a0007" });
    await serverPage("p_kid", { parent_id: "p_a", sort_key: "a0002" });
    await writes().move("p_kid", null);
    expect(await pageOps()).toEqual([{ op: "PATCH", table: "page", id: "p_kid", data: { parent_id: null, sort_key: "a0008" } }]);
  });

  it("moves a page into Private with its scope, stopping every share in it first, in one transaction", async () => {
    await serverPage("p_a");
    await serverPage("p_kid", { parent_id: "p_a" });
    await serverPage("p_other");
    await serverShare("p_a", "u_g");
    await serverShare("p_kid", "u_n", "edit");
    await serverShare("p_other", "u_g");
    await writes().move("p_a", null, "private");
    const tx = await db.getNextCrudTransaction();
    expect(tx?.crud.map((c) => [c.op, c.table, c.id, c.opData])).toEqual([
      ["DELETE", "page_share", "u_g:p_a", undefined],
      ["DELETE", "page_share", "u_n:p_kid", undefined],
      // PowerSync sends only the columns whose values changed: the parent stays empty, so it isn't sent.
      ["PATCH", "page", "p_a", { sort_key: "a0001", scope: "private" }],
    ]);
    await tx?.complete();
    expect(await db.getAll("SELECT id FROM page_share")).toEqual([{ id: "u_g:p_other" }]);
  });

  it("moves a Private page out to the workspace, or under a workspace page, with the workspace's scope", async () => {
    await serverPage("p_mine", { scope: "private" });
    await serverPage("p_mine2", { scope: "private" });
    await serverPage("p_w");
    await writes().move("p_mine", null, "workspace");
    await writes().move("p_mine2", "p_w");
    expect((await pageOps()).map((c) => c.data)).toEqual([
      { sort_key: "a0001", scope: "workspace" },
      // The first page under p_w gets the first key, which p_mine2 already had.
      { parent_id: "p_w", scope: "workspace" },
    ]);
  });

  it("puts a page under a Private page into Private, whatever section is asked for", async () => {
    await serverPage("p_mine", { scope: "private" });
    await serverPage("p_w");
    await writes().move("p_w", "p_mine", "workspace");
    expect((await pageOps()).map((c) => c.data)).toEqual([{ parent_id: "p_mine", scope: "private" }]);
    expect(await placeOf("p_w")).toEqual([{ parentId: "p_mine", scope: "private", sortKey: FIRST_KEY }]);
  });
});

describe("negative, moves", () => {
  it("queues nothing for a page the device doesn't hold, or a move to where the page already is", async () => {
    await serverPage("p_a");
    await serverPage("p_kid", { parent_id: "p_a" });
    await serverPage("p_mine", { scope: "private" });
    await writes().move("p_gone", null);
    await writes().move("p_kid", "p_a");
    await writes().move("p_a", null, "workspace");
    await writes().move("p_mine", null, "private");
    expect(await pageOps()).toEqual([]);
  });

  it("refuses to move a page inside itself or a page under it, and leaves everything as it was", async () => {
    await serverPage("p_a");
    await serverPage("p_kid", { parent_id: "p_a" });
    await serverShare("p_a", "u_g");
    await expect(writes().move("p_a", "p_kid", "private")).rejects.toThrow("A page can't move inside itself.");
    await expect(writes().move("p_a", "p_a")).rejects.toThrow("A page can't move inside itself.");
    expect(await pageOps()).toEqual([]);
    expect(await placeOf("p_a")).toEqual([{ parentId: null, scope: "workspace", sortKey: "a0000" }]);
    expect(await db.getAll("SELECT id FROM page_share")).toEqual([{ id: "u_g:p_a" }]);
  });

  it("stops no shares moving within the workspace, or within Private", async () => {
    await serverPage("p_a");
    await serverPage("p_b");
    await serverShare("p_a", "u_g");
    await writes().move("p_a", "p_b");
    expect((await pageOps()).map((c) => c.table)).toEqual(["page"]);
    expect(await db.getAll("SELECT id FROM page_share")).toEqual([{ id: "u_g:p_a" }]);
    // A share the device still holds on a Private page (the server never keeps one) isn't the move's to stop.
    await serverPage("p_m", { scope: "private" });
    await serverPage("p_m2", { scope: "private" });
    await serverShare("p_m", "u_g");
    await writes().move("p_m", "p_m2");
    expect((await pageOps()).map((c) => c.table)).toEqual(["page"]);
    expect(await db.getAll("SELECT id FROM page_share ORDER BY id")).toEqual([{ id: "u_g:p_a" }, { id: "u_g:p_m" }]);
  });
});

describe("edge cases, moves", () => {
  it("takes a page's section from the top of its tree, so a page under one just moved into Private goes with it", async () => {
    await serverPage("p_a");
    await serverPage("p_kid", { parent_id: "p_a" });
    await serverPage("p_w");
    await writes().move("p_a", null, "private");
    await q.drain();
    // The server hasn't rewritten p_kid yet; a page put under it, or made in it, is Private.
    await writes().move("p_w", "p_kid");
    const made = await writes().create("w_1", "p_kid");
    expect((await pageOps()).map((c) => (c.data as { scope?: string }).scope)).toEqual(["private", "private"]);
    expect(await db.getAll("SELECT scope FROM page WHERE id = ?", [made])).toEqual([{ scope: "private" }]);
  });

  it("moves a page under a parent the device doesn't hold to the section asked for, and a page whose parents loop by its own", async () => {
    await serverPage("p_a");
    await serverPage("p_x", { parent_id: "p_y", scope: "private" });
    await serverPage("p_y", { parent_id: "p_x", scope: "workspace" });
    await writes().move("p_a", "p_far", "private");
    await writes().move("p_x", null, "private");
    expect((await pageOps()).map((c) => [c.id, c.data])).toEqual([
      ["p_a", { parent_id: "p_far", scope: "private" }],
      ["p_x", { parent_id: null }],
    ]);
  });

  it("keeps the section of the page itself where three pages' parents loop, whichever depth the climb stops at", async () => {
    await serverPage("p_x", { parent_id: "p_z", scope: "private" });
    await serverPage("p_y", { parent_id: "p_x", scope: "workspace" });
    await serverPage("p_z", { parent_id: "p_y", scope: "workspace" });
    // Under p_x, which is Private by its own scope, a page goes into Private.
    await serverPage("p_w");
    await writes().move("p_w", "p_x", "workspace");
    expect((await pageOps()).map((c) => c.data)).toEqual([{ parent_id: "p_x", sort_key: "a0001", scope: "private" }]);
  });

  it("moves the same page twice offline as two PATCHes, each with its own opId, and a page with no shares into Private alone", async () => {
    await serverPage("p_a");
    await serverPage("p_b");
    await writes().move("p_a", "p_b");
    await writes().move("p_a", null, "private");
    const out = await queued();
    expect(out.map((c) => [c.op, c.table, c.id])).toEqual([
      ["PATCH", "page", "p_a"],
      ["PATCH", "page", "p_a"],
    ]);
    expect(new Set(out.map((c) => (c.metadata as { opId: string }).opId)).size).toBe(2);
  });
});

/** A guest's own row as the server sent it (M2 PR 11d), keyed `user:page`. */
async function serverGuestRow(pageId: string, over: Record<string, string | null> = {}, userId = "u_g") {
  const row = { user_id: userId, page_id: pageId, workspace_id: "w_1", level: "edit", parent_id: null, title: "T", icon: null, sort_key: "a0000", trashed_at: null, ...over };
  await db.execute(`INSERT INTO guest_page (id, ${Object.keys(row).join(", ")}) VALUES (?, ${Object.keys(row).map(() => "?").join(", ")})`, [`${userId}:${pageId}`, ...Object.values(row)]);
  await q.drain();
}
const guestRows = () => db.getAll("SELECT id, page_id AS pageId, parent_id AS parentId, sort_key AS sortKey, title, trashed_at AS trashedAt FROM guest_page ORDER BY id");

describe("positive, guests (M2 PR 11d)", () => {
  it("queues a guest's new page as a PUT of their own row, under the id the server will give it, after the parent's last page", async () => {
    await serverGuestRow("p_s");
    await serverGuestRow("p_old", { parent_id: "p_s", sort_key: "a0003", trashed_at: "2026-12-01T00:00:00Z" });
    const id = await writes().create("w_1", "p_s");
    expect(id).toMatch(/^p_/);
    expect(await queued()).toEqual([
      {
        op: "PUT",
        table: "guest_page",
        id: `u_g:${id}`,
        data: { user_id: "u_g", page_id: id, workspace_id: "w_1", level: "edit", parent_id: "p_s", title: "", sort_key: "a0004" },
        metadata: { opId: expect.stringMatching(/^o_/), createdAt: 1_765_000_000_000 },
      },
    ]);
    // No page row: a guest's device holds none, and the server's guest row replaces this one in place.
    expect(await db.getAll("SELECT id FROM page")).toEqual([]);
  });

  it("queues a guest's rename, trash and restore as PATCHes of their own row, only the changed column each", async () => {
    await serverGuestRow("p_s");
    const w = writes();
    await w.rename("p_s", "Plan");
    await w.trash("p_s");
    await w.restore("p_s");
    expect((await queued()).map(({ op, table, id, data }) => ({ op, table, id, data }))).toEqual([
      { op: "PATCH", table: "guest_page", id: "u_g:p_s", data: { title: "Plan" } },
      { op: "PATCH", table: "guest_page", id: "u_g:p_s", data: { trashed_at: "2025-12-06T05:46:40.000Z" } },
      { op: "PATCH", table: "guest_page", id: "u_g:p_s", data: { trashed_at: null } },
    ]);
  });

  it("moves a guest's page inside another of their pages, last there, as a PATCH of the parent and sort key alone", async () => {
    await serverGuestRow("p_s");
    await serverGuestRow("p_t", { sort_key: "a0001" });
    await serverGuestRow("p_t1", { parent_id: "p_t", sort_key: "a0007" });
    await serverGuestRow("p_a", { parent_id: "p_s" });
    await writes().move("p_a", "p_t");
    expect((await queued()).map(({ op, table, id, data }) => ({ op, table, id, data }))).toEqual([
      { op: "PATCH", table: "guest_page", id: "u_g:p_a", data: { parent_id: "p_t", sort_key: "a0008" } },
    ]);
  });

  it("knows a guest's restore hasn't reached the server, by the page's id", async () => {
    await serverGuestRow("p_s", { trashed_at: "2025-12-01T00:00:00Z" });
    await writes().restore("p_s");
    expect(await queue().restoring()).toEqual(new Set(["p_s"]));
    await queued();
    expect(await queue().restoring()).toEqual(new Set());
  });

  it("knows a guest's new page hasn't reached the server, by the page's id", async () => {
    await serverGuestRow("p_s");
    const made = await writes().create("w_1", "p_s");
    await writes().rename("p_s", "Renamed");
    expect(await queue().creating()).toEqual(new Set([made]));
    expect(await queue().unsent()).toBe(2);
    await queued();
    expect(await queue().creating()).toEqual(new Set());
  });
});

describe("negative, guests", () => {
  it("queues nothing for a guest's move to where the page already is", async () => {
    await serverGuestRow("p_s");
    await serverGuestRow("p_a", { parent_id: "p_s" });
    await writes().move("p_a", "p_s");
    await writes().move("p_s", null);
    expect(await queued()).toEqual([]);
  });

  it("refuses to move a guest's page inside itself or a page under it, and leaves the rows as they were", async () => {
    await serverGuestRow("p_s");
    await serverGuestRow("p_a", { parent_id: "p_s" });
    await serverGuestRow("p_b", { parent_id: "p_a" });
    const before = await guestRows();
    await expect(writes().move("p_s", "p_b")).rejects.toThrow("A page can't move inside itself.");
    await expect(writes().move("p_a", "p_a")).rejects.toThrow("A page can't move inside itself.");
    expect(await guestRows()).toEqual(before);
    expect(await queued()).toEqual([]);
  });

  it("writes a member's page row, not a guest row for the same page left on the device from before their role changed", async () => {
    await serverPage("p_a");
    await serverGuestRow("p_a");
    await serverGuestRow("p_s");
    await writes().rename("p_a", "Mine");
    const sub = await writes().create("w_1", "p_a");
    expect((await queued()).map(({ op, table, id }) => ({ op, table, id }))).toEqual([
      { op: "PATCH", table: "page", id: "p_a" },
      { op: "PUT", table: "page", id: sub },
    ]);
  });
});

describe("edge cases, guests", () => {
  it("lets the server refuse a guest's move to the top: the device sends it, with the empty parent", async () => {
    await serverGuestRow("p_s");
    await serverGuestRow("p_a", { parent_id: "p_s" });
    await writes().move("p_a", null, "private");
    expect((await queued()).map(({ table, id, data }) => ({ table, id, data }))).toEqual([{ table: "guest_page", id: "u_g:p_a", data: { parent_id: null, sort_key: "a0001" } }]);
  });

  it("starts a guest's first page inside a page at the first key, and keys guests' pages apart from the device's page rows", async () => {
    await serverPage("p_m", { sort_key: "a0009" });
    await serverGuestRow("p_s");
    await serverGuestRow("p_x", { parent_id: "p_m", sort_key: "a0002" });
    const sub = await writes().create("w_1", "p_s");
    const [change] = await queued();
    expect(change).toMatchObject({ table: "guest_page", id: `u_g:${sub}`, data: { sort_key: FIRST_KEY } });
    await writes().move("p_s", "p_m");
    // The guest's row under p_m is a0002; the page row's own children don't count, since the device holds this as a guest's page.
    expect((await queued()).map((c) => c.data)).toEqual([{ parent_id: "p_m", sort_key: "a0003" }]);
  });

  it("moves a guest's page whose rows loop without climbing forever, and makes Unicode titles as they are", async () => {
    await serverGuestRow("p_l1", { parent_id: "p_l2", sort_key: "a0005" });
    await serverGuestRow("p_l2", { parent_id: "p_l1" });
    await serverGuestRow("p_s");
    await writes().move("p_l1", "p_s");
    await writes().rename("p_l1", "Ünïcödé 🧪");
    expect((await queued()).map((c) => c.data)).toEqual([{ parent_id: "p_s", sort_key: FIRST_KEY }, { title: "Ünïcödé 🧪" }]);
  });
});
