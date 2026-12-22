import type { PowerSyncDatabase } from "@powersync/node";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linkTokenHash } from "../links/token.ts";
import { readRows } from "./queries.ts";
import { queueDb } from "./queue-testing.ts";
import { linkWrites, memberWrites, workspaceWrites } from "./writes.ts";

/**
 * Read-only links on the device (M2 PR 12c), on PowerSync's real queue: what making, replacing and revoking a link
 * queue, and what the share dialog reads back.
 */
let q: Awaited<ReturnType<typeof queueDb>>;
let db: PowerSyncDatabase;
beforeEach(async () => {
  q = await queueDb();
  db = q.db;
});
afterEach(async () => q.close());

async function queued() {
  const out: Array<{ op: string; table: string; id: string; data: unknown; metadata: unknown; tx: number | undefined }> = [];
  for (let tx = await db.getNextCrudTransaction(); tx !== null; tx = await db.getNextCrudTransaction()) {
    for (const c of tx.crud) out.push({ op: c.op, table: c.table, id: c.id, data: c.opData, metadata: c.metadata === undefined ? undefined : JSON.parse(c.metadata), tx: tx.transactionId });
    await tx.complete();
  }
  return out;
}
const NOW = 1_765_000_000_000;
let ids = 0;
let tokens = 0;
const TOKEN = (n: number) => `${String(n).padStart(2, "0")}${"A".repeat(41)}`;
const options = { now: () => NOW, newId: (prefix: string) => `${prefix}_${++ids}`, newToken: () => TOKEN(++tokens) };
const links = () => linkWrites(db, options);
const reads = () => readRows((sql, params) => db.getAll(sql, params));
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Rows as the server sent them, taken off the queue. */
async function server(table: string, row: Record<string, string | number | null>) {
  await db.execute(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
  await q.drain();
}
const page = (id: string, parent: string | null = null, title = `Title ${id}`) => server("page", { id, workspace_id: "w_1", parent_id: parent, scope: "workspace", title, sort_key: "a0000" });
const serverLink = (id: string, pageId: string, over: Record<string, string | null> = {}) =>
  server("page_link", { id, page_id: pageId, workspace_id: "w_1", created_by: "u_1", created_at: "2026-12-01T10:00:00.000Z", revoked_at: null, last_viewed_at: null, ...over });

describe("positive", () => {
  it("queues a new link with its page, workspace, maker and the token's hash, and returns the token", async () => {
    const made = await links().make("p_1", "w_1", "u_1");
    expect(made.token).toBe(TOKEN(tokens));
    expect(await queued()).toEqual([
      {
        op: "PUT",
        table: "page_link",
        id: made.id,
        data: { page_id: "p_1", workspace_id: "w_1", created_by: "u_1", token_hash: sha(made.token) },
        metadata: { opId: expect.stringMatching(/^o_/), createdAt: NOW },
        tx: expect.any(Number),
      },
    ]);
  });

  it("revokes a link by stamping when, as a PATCH of revoked_at only", async () => {
    await serverLink("l_a", "p_1");
    await links().revoke("l_a");
    expect(await queued()).toEqual([
      { op: "PATCH", table: "page_link", id: "l_a", data: { revoked_at: new Date(NOW).toISOString() }, metadata: { opId: expect.stringMatching(/^o_/), createdAt: NOW }, tx: expect.any(Number) },
    ]);
  });

  it("replaces links in one transaction: the old ones revoked, then the new one made", async () => {
    await serverLink("l_a", "p_1");
    await serverLink("l_b", "p_1");
    const made = await links().make("p_1", "w_1", "u_1", ["l_a", "l_b"]);
    const out = await queued();
    expect(out.map((c) => [c.op, c.id])).toEqual([
      ["PATCH", "l_a"],
      ["PATCH", "l_b"],
      ["PUT", made.id],
    ]);
    expect(new Set(out.map((c) => c.tx)).size).toBe(1);
  });

  it("reads a page's live links and its ancestors', nearest first, with makers, roles and views", async () => {
    await page("p_top");
    await page("p_mid", "p_top", "Mid");
    await page("p_leaf", "p_mid");
    await server("profile", { id: "u_1", name: "Ada" });
    await server("workspace_member", { id: "u_1:w_1", workspace_id: "w_1", user_id: "u_1", role: "member" });
    await serverLink("l_top", "p_top", { created_at: "2026-11-01T00:00:00.000Z" });
    await serverLink("l_leaf_new", "p_leaf", { created_at: "2026-12-02T00:00:00.000Z", last_viewed_at: "2026-12-03T00:00:00.000Z" });
    await serverLink("l_leaf_old", "p_leaf", { created_at: "2026-12-01T00:00:00.000Z", created_by: "u_gone" });
    await serverLink("l_mid_revoked", "p_mid", { revoked_at: "2026-12-04T00:00:00.000Z" });
    await serverLink("l_other", "p_elsewhere");
    expect(await reads().links("p_leaf")).toEqual([
      { id: "l_leaf_old", createdBy: "u_gone", name: "", role: null, createdAt: "2026-12-01T00:00:00.000Z", lastViewedAt: null, fromId: "p_leaf", fromTitle: "Title p_leaf", depth: 0 },
      { id: "l_leaf_new", createdBy: "u_1", name: "Ada", role: "member", createdAt: "2026-12-02T00:00:00.000Z", lastViewedAt: "2026-12-03T00:00:00.000Z", fromId: "p_leaf", fromTitle: "Title p_leaf", depth: 0 },
      { id: "l_top", createdBy: "u_1", name: "Ada", role: "member", createdAt: "2026-11-01T00:00:00.000Z", lastViewedAt: null, fromId: "p_top", fromTitle: "Title p_top", depth: 2 },
    ]);
  });

  it("reads the workspace's switch", async () => {
    await server("workspace", { id: "w_on", name: "On", links_enabled: 1 });
    await server("workspace", { id: "w_off", name: "Off", links_enabled: 0 });
    expect([await reads().linksEnabled("w_on"), await reads().linksEnabled("w_off")]).toEqual([true, false]);
  });

  it("lists every link of a workspace, live first and newest first, with its page and maker (M2 PR 12d)", async () => {
    await page("p_1", null, "One");
    await server("page", { id: "p_bin", workspace_id: "w_1", parent_id: null, scope: "workspace", title: "Binned", sort_key: "a1", trashed_at: "2026-12-05T00:00:00.000Z" });
    await server("profile", { id: "u_1", name: "Ada" });
    await server("workspace_member", { id: "u_1:w_1", workspace_id: "w_1", user_id: "u_1", role: "admin" });
    await serverLink("l_old", "p_1", { created_at: "2026-11-01T00:00:00.000Z" });
    await serverLink("l_new", "p_bin", { created_at: "2026-12-01T00:00:00.000Z", last_viewed_at: "2026-12-02T00:00:00.000Z" });
    await serverLink("l_revoked", "p_gone", { created_at: "2026-12-03T00:00:00.000Z", revoked_at: "2026-12-04T00:00:00.000Z", created_by: "u_left" });
    await server("page_link", { id: "l_other_ws", page_id: "p_1", workspace_id: "w_2", created_by: "u_1", created_at: null, revoked_at: null, last_viewed_at: null });
    const made = await links().make("p_1", "w_1", "u_1");
    expect(await reads().workspaceLinks("w_1")).toEqual([
      { id: made.id, pageId: "p_1", title: "One", trashed: false, createdBy: "u_1", name: "Ada", role: "admin", createdAt: null, revokedAt: null, lastViewedAt: null },
      { id: "l_new", pageId: "p_bin", title: "Binned", trashed: true, createdBy: "u_1", name: "Ada", role: "admin", createdAt: "2026-12-01T00:00:00.000Z", revokedAt: null, lastViewedAt: "2026-12-02T00:00:00.000Z" },
      { id: "l_old", pageId: "p_1", title: "One", trashed: false, createdBy: "u_1", name: "Ada", role: "admin", createdAt: "2026-11-01T00:00:00.000Z", revokedAt: null, lastViewedAt: null },
      { id: "l_revoked", pageId: "p_gone", title: null, trashed: false, createdBy: "u_left", name: "", role: null, createdAt: "2026-12-03T00:00:00.000Z", revokedAt: "2026-12-04T00:00:00.000Z", lastViewedAt: null },
    ]);
  });

  it("puts the links an owner or admin keeps in a removal's or role change's metadata (M2 PR 12d)", async () => {
    await server("workspace_member", { id: "u_b:w_1", workspace_id: "w_1", user_id: "u_b", role: "member" });
    await server("workspace_member", { id: "u_c:w_1", workspace_id: "w_1", user_id: "u_c", role: "member" });
    const m = memberWrites(db, options);
    await m.setRole("u_b:w_1", "guest", ["l_1", "l_2", "l_1"]);
    await m.remove("u_c:w_1", ["l_3"]);
    const out = await queued();
    expect(out.map((c) => [c.op, c.id, c.metadata])).toEqual([
      ["PATCH", "u_b:w_1", { opId: expect.stringMatching(/^o_/), createdAt: NOW, keepLinks: ["l_1", "l_2"] }],
      ["DELETE", "u_c:w_1", { opId: expect.stringMatching(/^o_/), createdAt: NOW, keepLinks: ["l_3"] }],
    ]);
  });

  it("switches links off and on for a workspace as a PATCH of links_enabled (M2 PR 12d)", async () => {
    await server("workspace", { id: "w_1", name: "Studio", links_enabled: 1 });
    const w = workspaceWrites(db, options);
    await w.setLinks("w_1", false);
    await w.setLinks("w_1", true);
    expect((await queued()).map((c) => [c.op, c.table, c.id, c.data])).toEqual([
      ["PATCH", "workspace", "w_1", { links_enabled: 0 }],
      ["PATCH", "workspace", "w_1", { links_enabled: 1 }],
    ]);
  });

  it("renames a workspace as a PATCH of its name, and queues nothing for one it doesn't change or hold", async () => {
    await server("workspace", { id: "w_1", name: "Studio", links_enabled: 1 });
    const w = workspaceWrites(db, options);
    await w.rename("w_1", "Fernway");
    await w.rename("w_1", "Fernway");
    await w.rename("w_none", "Nowhere");
    expect((await queued()).map((c) => [c.op, c.table, c.id, c.data, c.metadata])).toEqual([["PATCH", "workspace", "w_1", { name: "Fernway" }, { opId: expect.stringMatching(/^o_/), createdAt: NOW }]]);
  });

  it("hashes a token as the server does", async () => {
    expect(await linkTokenHash("abc")).toBe(sha("abc"));
  });
});

describe("negative", () => {
  it("queues nothing to revoke a link already revoked, or one the device doesn't hold", async () => {
    await serverLink("l_a", "p_1", { revoked_at: "2026-12-04T00:00:00.000Z" });
    await links().revoke("l_a");
    await links().revoke("l_none");
    expect(await queued()).toEqual([]);
    expect(await db.getAll("SELECT revoked_at AS at FROM page_link WHERE id = 'l_a'")).toEqual([{ at: "2026-12-04T00:00:00.000Z" }]);
  });

  it("makes nothing when hashing fails, and leaves the links it was to replace alone", async () => {
    await serverLink("l_a", "p_1");
    const failing = linkWrites(db, { ...options, hash: () => Promise.reject(new Error("no crypto")) });
    await expect(failing.make("p_1", "w_1", "u_1", ["l_a"])).rejects.toThrow("no crypto");
    expect(await queued()).toEqual([]);
    expect(await db.getAll("SELECT id, revoked_at AS at FROM page_link")).toEqual([{ id: "l_a", at: null }]);
  });

  it("keeps no links in metadata when none are kept, and queues nothing for a workspace or switch that doesn't change", async () => {
    await server("workspace_member", { id: "u_b:w_1", workspace_id: "w_1", user_id: "u_b", role: "member" });
    await memberWrites(db, options).remove("u_b:w_1", []);
    expect((await queued()).map((c) => c.metadata)).toEqual([{ opId: expect.stringMatching(/^o_/), createdAt: NOW }]);
    await server("workspace", { id: "w_1", name: "Studio", links_enabled: 0 });
    await workspaceWrites(db, options).setLinks("w_1", false);
    await workspaceWrites(db, options).setLinks("w_none", true);
    expect(await queued()).toEqual([]);
    expect(await reads().workspaceLinks("w_none")).toEqual([]);
    // A role this app doesn't know reads as none, so the maker shows as a former member.
    await server("workspace_member", { id: "u_x:w_1", workspace_id: "w_1", user_id: "u_x", role: "superuser" });
    await serverLink("l_x", "p_1", { created_by: "u_x" });
    expect((await reads().workspaceLinks("w_1")).map((l) => [l.id, l.role])).toEqual([["l_x", null]]);
  });

  it("reads no links for a page the device doesn't hold, and keeps an unknown role as none", async () => {
    await serverLink("l_a", "p_missing");
    expect(await reads().links("p_missing")).toEqual([]);
    await page("p_1");
    await server("workspace_member", { id: "u_1:w_1", workspace_id: "w_1", user_id: "u_1", role: "superuser" });
    await serverLink("l_b", "p_1");
    expect((await reads().links("p_1")).map((l) => l.role)).toEqual([null]);
  });
});

describe("edge cases", () => {
  it("lists a link made here before the server's copy, last, with no time, and its hash gone once the server's arrives", async () => {
    await page("p_1");
    await serverLink("l_old", "p_1");
    const made = await links().make("p_1", "w_1", "u_1");
    expect((await reads().links("p_1")).map((l) => [l.id, l.createdAt])).toEqual([
      ["l_old", "2026-12-01T10:00:00.000Z"],
      [made.id, null],
    ]);
    await queued();
    // The server's copy replaces the row: no hash comes back.
    await db.execute("UPDATE page_link SET token_hash = NULL, created_at = ? WHERE id = ?", ["2026-12-09T00:00:00.000Z", made.id]);
    expect(await db.getAll("SELECT token_hash AS hash FROM page_link WHERE id = ?", [made.id])).toEqual([{ hash: null }]);
  });

  it("treats a workspace the device doesn't hold, or whose switch isn't known, as allowing links", async () => {
    await server("workspace", { id: "w_unknown", name: "U", links_enabled: null });
    expect([await reads().linksEnabled("w_none"), await reads().linksEnabled("w_unknown")]).toEqual([true, true]);
  });

  it("names a page above with no title as empty, not missing", async () => {
    await server("page", { id: "p_bare", workspace_id: "w_1", parent_id: null, scope: "workspace", title: null, sort_key: "a0000" });
    await page("p_kid", "p_bare");
    await serverLink("l_bare", "p_bare");
    expect((await reads().links("p_kid")).map((l) => [l.id, l.fromTitle])).toEqual([["l_bare", ""]]);
  });

  it("stops at a loop of parents, listing each page's links once", async () => {
    await page("p_a", "p_b");
    await page("p_b", "p_a");
    await serverLink("l_a", "p_a");
    await serverLink("l_b", "p_b");
    expect((await reads().links("p_a")).map((l) => [l.id, l.depth])).toEqual([
      ["l_a", 0],
      ["l_b", 1],
    ]);
  });

  it("makes a new token and id each time, and replacing nothing is a plain make", async () => {
    const w = links();
    const [a, b] = [await w.make("p_1", "w_1", "u_1", []), await w.make("p_1", "w_1", "u_1")];
    expect(a.token).not.toBe(b.token);
    expect(a.id).not.toBe(b.id);
    expect((await queued()).map((c) => c.op)).toEqual(["PUT", "PUT"]);
  });
});
