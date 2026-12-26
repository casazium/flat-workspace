import { MAX_GUEST_ROWS_PER_CHANGE, MAX_PAGES_PER_GUEST, oracleGuestRows, sortRows, type GuestRow, type Role } from "@workspace/access";
import { ACCESS_CHANNEL } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { applyUpload, LEDGER_DAYS, MAX_AGE_MS, MAX_SKEW_MS, pruneLedger, type Result } from "./apply.ts";
import { parseUpload } from "./parse.ts";
import { guestRowsOf, loadWorld } from "./store.ts";

/**
 * The write endpoint's core against Postgres (docs/design/m2-sync.md, "Writes"; M2 PR 8a), ported from
 * spikes/row-sync/src/m2/apply.test.ts. Every rule in the role table is attempted from the negative side, directly
 * against the endpoint, as a guest, a removed member and a stranger would. Shares are written straight to the tables
 * here, with their guest rows computed by the oracle; writing them through the endpoint is PR 8b.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const NOW = Date.UTC(2026, 11, 7, 12);

async function workspace(): Promise<string> {
  const ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  return ws;
}

async function person(ws: string | null, role: Role = "member", removed = false): Promise<string> {
  const user = id("u");
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  if (ws !== null) await join(ws, user, role, removed);
  return user;
}

async function join(ws: string, user: string, role: Role, removed = false): Promise<void> {
  await pool.query(
    `INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role, removed_at = EXCLUDED.removed_at`,
    [ws, user, role, removed],
  );
}

type RawOp = { op: "PUT" | "PATCH" | "DELETE"; table?: "page" | "guest_page"; id: string; data?: Record<string, unknown>; opId?: string; createdAt?: number };
let opCount = 0;
const raw = (o: RawOp) => ({
  op: o.op,
  table: o.table ?? "page",
  id: o.id,
  ...(o.data === undefined ? {} : { data: o.data }),
  metadata: JSON.stringify({ opId: o.opId ?? `op_${++opCount}`, createdAt: o.createdAt ?? NOW - 1000 }),
});

async function upload(actor: string, ops: RawOp[], { install = "i1", now = NOW, forGood = true } = {}): Promise<Result[]> {
  return (await applyUpload(pool, actor, parseUpload({ installId: install, ops: ops.map(raw) }), { now, forGood })).results;
}
const statuses = (results: Result[]) => results.map((r) => r.status);
/** Each operation in its own upload, so one refusal doesn't make later operations on the same row skip. */
async function each(actor: string, ops: RawOp[]): Promise<Result[]> {
  const out: Result[] = [];
  for (const op of ops) out.push(...(await upload(actor, [op])));
  return out;
}

const create = (pageId: string, ws: string, data: Record<string, unknown> = {}): RawOp => ({ op: "PUT", id: pageId, data: { workspace_id: ws, sort_key: "a", title: "", ...data } });

type Row = { id: string; parent_id: string | null; title: string; icon: string | null; sort_key: string; scope: string; owner_id: string | null; created_by: string | null; trashed: boolean };
async function pageOf(pageId: string): Promise<Row | undefined> {
  const { rows } = await pool.query<Row>(
    "SELECT id, parent_id, title, icon, sort_key, scope, owner_id, created_by, trashed_at IS NOT NULL AS trashed FROM app.page WHERE id = $1",
    [pageId],
  );
  return rows[0];
}

/** A page written straight to the table, as M1 or an earlier upload left it. */
async function seed(ws: string, pageId: string, extra: { parent?: string | null; createdBy?: string | null; scope?: "private"; owner?: string } = {}): Promise<string> {
  await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key, created_by, scope, owner_id) VALUES ($1, $2, $3, 'a', $4, $5, $6)", [
    pageId,
    ws,
    extra.parent ?? null,
    extra.createdBy ?? null,
    extra.scope ?? "workspace",
    extra.owner ?? null,
  ]);
  return pageId;
}

/** Shares a page and rewrites the workspace's guest rows from the oracle, as PR 8b's endpoint will. */
async function share(ws: string, pageId: string, user: string, level: "view" | "edit"): Promise<void> {
  await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, $3) ON CONFLICT (page_id, user_id) DO UPDATE SET level = EXCLUDED.level", [
    pageId,
    user,
    level,
  ]);
  await pool.query("DELETE FROM app.guest_page WHERE workspace_id = $1", [ws]);
  for (const r of oracleGuestRows(await loadWorld(pool as unknown as pg.ClientBase, [ws]))) {
    await pool.query(
      "INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, icon, parent_id, sort_key, trashed_at) VALUES ($1 || ':' || $2, $1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [r.userId, r.pageId, r.workspaceId, r.level, r.title, r.icon, r.parentId, r.sortKey, r.trashedAt],
    );
  }
}

/** The guest table as stored, and as the from-scratch oracle says it should be. */
async function guestTable(ws: string): Promise<{ stored: GuestRow[]; oracle: GuestRow[] }> {
  const ids = (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1", [ws])).rows.map((r) => r.id);
  const stored = sortRows(await guestRowsOf(pool as unknown as pg.ClientBase, ids));
  return { stored, oracle: oracleGuestRows(await loadWorld(pool as unknown as pg.ClientBase, [ws])) };
}

describe("positive", () => {
  it("applies creates, renames, icons, moves, trash and restore, one result per operation", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const [a, b] = [id("p"), id("p")];
    const results = await upload(me, [
      create(a, ws, { title: "A" }),
      create(b, ws, { title: "B", parent_id: a, sort_key: "b" }),
      { op: "PATCH", id: a, data: { title: "A2", icon: "📄" } },
      { op: "PATCH", id: b, data: { parent_id: null, sort_key: "c" } },
      { op: "PATCH", id: a, data: { trashed_at: "2026-01-01T00:00:00Z" } },
      { op: "PATCH", id: a, data: { trashed_at: null } },
    ]);
    expect(statuses(results)).toEqual(["applied", "applied", "applied", "applied", "applied", "applied"]);
    expect(await pageOf(a)).toMatchObject({ title: "A2", icon: "📄", trashed: false, created_by: me, scope: "workspace" });
    expect(await pageOf(b)).toMatchObject({ parent_id: null, sort_key: "c", created_by: me });
  });

  it("stamps the trash with the server's time, never the client's, and restores what was trashed together", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const top = await seed(ws, id("p"));
    const child = await seed(ws, id("p"), { parent: top });
    expect(statuses(await upload(me, [{ op: "PATCH", id: top, data: { trashed_at: "1999-01-01T00:00:00Z" } }]))).toEqual(["applied"]);
    const { rows } = await pool.query<{ trashed_at: Date }>("SELECT trashed_at FROM app.page WHERE id = ANY($1)", [[top, child]]);
    expect(rows.map((r) => r.trashed_at.getTime())).toEqual([NOW, NOW]);
    await upload(me, [{ op: "PATCH", id: top, data: { trashed_at: null } }]);
    expect([(await pageOf(top))!.trashed, (await pageOf(child))!.trashed]).toEqual([false, false]);
  });

  it("returns the original result for a retried operation and doesn't apply it twice", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const p = id("p");
    const op = create(p, ws, { title: "once" });
    op.opId = "retry_1";
    expect(statuses(await upload(me, [op]))).toEqual(["applied"]);
    await pool.query("UPDATE app.page SET title = 'changed since' WHERE id = $1", [p]);
    expect(await upload(me, [op])).toEqual([{ opId: "retry_1", status: "duplicate", originalStatus: "applied" }]);
    expect((await pageOf(p))!.title).toBe("changed since");
  });

  it("answers a retried refusal with the refusal, so the device doesn't try it for ever", async () => {
    const ws = await workspace();
    const guest = await person(ws, "guest");
    const op = create(id("p"), ws);
    op.opId = "refused_once";
    expect(statuses(await upload(guest, [op]))).toEqual(["rejected:forbidden"]);
    expect(await upload(guest, [op])).toEqual([{ opId: "refused_once", status: "duplicate", originalStatus: "rejected:forbidden" }]);
  });

  it("moves a page and its subtree into its creator's Private section and back", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const [top, child] = [id("p"), id("p")];
    await upload(me, [create(top, ws), create(child, ws, { parent_id: top })]);
    expect(statuses(await upload(me, [{ op: "PATCH", id: top, data: { scope: "private" } }]))).toEqual(["applied"]);
    expect(await pageOf(child)).toMatchObject({ scope: "private", owner_id: me });
    expect((await pool.query("SELECT scope_id FROM app.page WHERE id = $1", [child])).rows[0]).toEqual({ scope_id: me });
    expect(statuses(await upload(me, [{ op: "PATCH", id: top, data: { scope: "workspace" } }]))).toEqual(["applied"]);
    expect(await pageOf(child)).toMatchObject({ scope: "workspace", owner_id: null });
  });

  it("creates a page in the writer's Private section, owned by them", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const p = id("p");
    expect(statuses(await upload(me, [create(p, ws, { scope: "private" })]))).toEqual(["applied"]);
    expect(await pageOf(p)).toMatchObject({ scope: "private", owner_id: me, created_by: me });
  });

  it("stores the session's person as a new page's maker when the change names them, and refuses it naming anyone else", async () => {
    const ws = await workspace();
    const [me, other] = [await person(ws), await person(ws)];
    const [mine, forged] = [id("p"), id("p")];
    expect(statuses(await each(me, [create(mine, ws, { created_by: me }), create(forged, ws, { created_by: other })]))).toEqual(["applied", "rejected:invalid"]);
    expect(await pageOf(mine)).toMatchObject({ created_by: me });
    expect(await pageOf(forged)).toBeUndefined();
    // Its answer lost, the same change is sent again by a tab of the other version: still saved, not a mismatch.
    const again = id("p");
    expect(statuses(await upload(me, [{ ...create(again, ws, { created_by: me }), opId: "again" }]))).toEqual(["applied"]);
    expect(await upload(me, [{ ...create(again, ws), opId: "again" }])).toMatchObject([{ status: "duplicate", originalStatus: "applied" }]);
  });

  it("lets a guest edit, create under and move within their edit share, through their own guest rows", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const guest = await person(ws, "guest");
    const top = await seed(ws, id("p"), { createdBy: owner });
    const sub = await seed(ws, id("p"), { parent: top });
    await share(ws, top, guest, "edit");
    const made = id("p");
    const results = await upload(guest, [
      { op: "PATCH", table: "guest_page", id: `${guest}:${sub}`, data: { title: "by guest", level: "edit", user_id: guest, page_id: sub } },
      { op: "PUT", table: "guest_page", id: `${guest}:${made}`, data: { workspace_id: ws, parent_id: sub, sort_key: "b", title: "new", level: "edit" } },
      { op: "PATCH", table: "guest_page", id: `${guest}:${made}`, data: { parent_id: top } },
    ]);
    expect(statuses(results)).toEqual(["applied", "applied", "applied"]);
    expect(await pageOf(sub)).toMatchObject({ title: "by guest" });
    expect(await pageOf(made)).toMatchObject({ parent_id: top, created_by: guest, scope: "workspace" });
    const { stored, oracle } = await guestTable(ws);
    expect(stored).toEqual(oracle);
    expect(stored.find((r) => r.pageId === made)).toMatchObject({ level: "edit", title: "new", parentId: top });
  });

  it("keeps the guest table equal to the oracle as pages move in and out of shares, are renamed, trashed and deleted", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const [g1, g2] = [await person(ws, "guest"), await person(ws, "guest")];
    const shared = await seed(ws, id("p"));
    const other = await seed(ws, id("p"));
    const inner = await seed(ws, id("p"), { parent: other });
    await share(ws, shared, g1, "view");
    await share(ws, other, g2, "edit");
    const steps: RawOp[][] = [
      [{ op: "PATCH", id: inner, data: { parent_id: shared } }],
      [{ op: "PATCH", id: shared, data: { title: "renamed", icon: "x" } }],
      [{ op: "PATCH", id: inner, data: { trashed_at: "now" } }],
      [{ op: "PATCH", id: inner, data: { trashed_at: null } }],
      [{ op: "PATCH", id: shared, data: { parent_id: other } }],
      [{ op: "PATCH", id: inner, data: { trashed_at: "now" } }, { op: "DELETE", id: inner }],
    ];
    for (const step of steps) {
      expect(statuses(await upload(owner, step)).every((s) => s === "applied")).toBe(true);
      const { stored, oracle } = await guestTable(ws);
      expect(stored).toEqual(oracle);
    }
    const { stored } = await guestTable(ws);
    expect(stored.filter((r) => r.userId === g2).map((r) => r.pageId).sort()).toEqual([other, shared].sort());
  });

  it("tells apps/sync to check open pages again after a trash, a restore, a move and a delete, and not after a rename", async () => {
    const ws = await workspace();
    const me = await person(ws, "owner");
    const p = await seed(ws, id("p"));
    const listener = new pg.Client({ connectionString: db.url });
    await listener.connect();
    const heard: string[] = [];
    listener.on("notification", (m) => heard.push(m.payload ?? ""));
    await listener.query(`LISTEN ${ACCESS_CHANNEL}`);
    try {
      await upload(me, [{ op: "PATCH", id: p, data: { title: "quiet" } }]);
      await upload(me, [{ op: "PATCH", id: p, data: { trashed_at: "x" } }]);
      await upload(me, [{ op: "PATCH", id: p, data: { trashed_at: null } }]);
      await upload(me, [{ op: "PATCH", id: p, data: { trashed_at: "x" } }]);
      await upload(me, [{ op: "DELETE", id: p }]);
      await listener.query("SELECT 1");
      expect(heard).toEqual(Array(4).fill(JSON.stringify({ p: [p] })));
    } finally {
      await listener.end();
    }
  });

  it("deletes a trashed page and its subtree, bodies and guest rows included, for an owner or admin", async () => {
    const ws = await workspace();
    const admin = await person(ws, "admin");
    const guest = await person(ws, "guest");
    const top = await seed(ws, id("p"));
    const child = await seed(ws, id("p"), { parent: top });
    await share(ws, top, guest, "view");
    await pool.query("INSERT INTO page_bodies.page_body (page_id, state) VALUES ($1, '\\x00')", [child]).catch(() => undefined);
    await upload(admin, [{ op: "PATCH", id: top, data: { trashed_at: "x" } }]);
    expect(statuses(await upload(admin, [{ op: "DELETE", id: top }]))).toEqual(["applied"]);
    expect([await pageOf(top), await pageOf(child)]).toEqual([undefined, undefined]);
    expect((await guestTable(ws)).stored).toEqual([]);
  });

  it("holds an upload to a fixed number of queries, however many operations it has", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const count = async (k: number) => {
      const ops = Array.from({ length: k }, (_, i) => create(id("p"), ws, { sort_key: `k${i}` }));
      return (await applyUpload(pool, me, parseUpload({ installId: "count", ops: ops.map(raw) }), { now: NOW })).queries;
    };
    const one = await count(1);
    expect(await count(200)).toBe(one);
    expect(one).toBeLessThanOrEqual(13);
  });
});

describe("negative", () => {
  it("refuses everything a guest may not do, directly against the endpoint", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const guest = await person(ws, "guest");
    const viewOnly = await seed(ws, id("p"), { createdBy: owner });
    const editable = await seed(ws, id("p"), { createdBy: owner });
    const hidden = await seed(ws, id("p"), { createdBy: owner });
    await share(ws, viewOnly, guest, "view");
    await share(ws, editable, guest, "edit");
    const results = await each(guest, [
      // a top-level page, in the workspace or a Private section they don't have
      create(id("p"), ws),
      create(id("p"), ws, { scope: "private" }),
      // edit or create under a page shared for viewing only
      { op: "PATCH", table: "guest_page", id: `${guest}:${viewOnly}`, data: { title: "no" } },
      { op: "PUT", table: "guest_page", id: `${guest}:${id("p")}`, data: { workspace_id: ws, parent_id: viewOnly, sort_key: "a" } },
      // anything on a page not shared with them, even by its page id
      { op: "PATCH", id: hidden, data: { title: "no" } },
      { op: "PATCH", table: "guest_page", id: `${guest}:${hidden}`, data: { title: "no" } },
      // move a shared page out of their share, to the top or under a page they can't see
      { op: "PATCH", table: "guest_page", id: `${guest}:${editable}`, data: { parent_id: hidden } },
      // delete from the trash, or move into a Private section
      { op: "DELETE", table: "guest_page", id: `${guest}:${editable}` },
      { op: "PATCH", table: "guest_page", id: `${guest}:${editable}`, data: { scope: "private" } },
    ]);
    expect(statuses(results)).toEqual([
      "rejected:forbidden",
      "rejected:forbidden",
      "rejected:forbidden",
      "rejected:forbidden",
      "rejected:not_found",
      "rejected:not_found",
      "rejected:not_found",
      "rejected:forbidden",
      "rejected:forbidden",
    ]);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.page WHERE workspace_id = $1", [ws])).rows[0]).toEqual({ n: 3 });
    expect(await pageOf(editable)).toMatchObject({ title: "", parent_id: null, trashed: false, scope: "workspace" });
  });

  it("refuses a guest's write to another user's guest row, and an empty or malformed one", async () => {
    const ws = await workspace();
    const [g1, g2] = [await person(ws, "guest"), await person(ws, "guest")];
    const p = await seed(ws, id("p"));
    await share(ws, p, g1, "edit");
    await share(ws, p, g2, "edit");
    const results = await upload(g2, [
      { op: "PATCH", table: "guest_page", id: `${g1}:${p}`, data: { title: "not mine" } },
      { op: "PATCH", table: "guest_page", id: `${g2}:`, data: { title: "empty" } },
      { op: "PATCH", table: "guest_page", id: p, data: { title: "no prefix" } },
    ]);
    expect(statuses(results)).toEqual(["rejected:not_found", "rejected:not_found", "rejected:not_found"]);
  });

  it("refuses a removed member's whole batch, and a stranger's, one rejection each", async () => {
    const ws = await workspace();
    const removed = await person(ws, "member", true);
    const stranger = await person(null);
    const p = await seed(ws, id("p"));
    for (const who of [removed, stranger]) {
      const results = await each(who, [create(id("p"), ws), { op: "PATCH", id: p, data: { title: "no" } }, { op: "DELETE", id: p }]);
      expect(statuses(results)).toEqual(["rejected:not_found", "rejected:not_found", "rejected:not_found"]);
    }
    expect(await pageOf(p)).toMatchObject({ title: "" });
  });

  it("keeps Private pages from everyone but their owner, owners and admins included", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const mine = await seed(ws, id("p"), { scope: "private", owner: me, createdBy: me });
    for (const role of ["owner", "admin", "member"] as const) {
      const other = await person(ws, role);
      const results = await each(other, [
        { op: "PATCH", id: mine, data: { title: "peek" } },
        // A value the schema refuses must still say "not found", or the refusal would reveal the page exists.
        { op: "PATCH", id: mine, data: { title: "x".repeat(5_000) } },
        { op: "PATCH", id: mine, data: { trashed_at: "x" } },
        create(id("p"), ws, { parent_id: mine, scope: "private" }),
        create(mine, ws),
      ]);
      expect(statuses(results), role).toEqual(Array(5).fill("rejected:not_found"));
    }
    expect(await pageOf(mine)).toMatchObject({ title: "", trashed: false });
  });

  it("refuses to move into Private a page someone else made, an M1 page, or one with a share", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const other = await person(ws);
    const guest = await person(ws, "guest");
    const theirs = await seed(ws, id("p"), { createdBy: other });
    const m1 = await seed(ws, id("p"));
    const mixed = await seed(ws, id("p"), { createdBy: me });
    await seed(ws, id("p"), { parent: mixed, createdBy: other });
    const sharedPage = await seed(ws, id("p"), { createdBy: me });
    await share(ws, sharedPage, guest, "view");
    const results = await upload(me, [theirs, m1, mixed, sharedPage].map((p) => ({ op: "PATCH" as const, id: p, data: { scope: "private" } })));
    expect(statuses(results)).toEqual(["rejected:forbidden", "rejected:forbidden", "rejected:forbidden", "rejected:invalid"]);
    for (const owner of ["owner", "admin"] as const) {
      const boss = await person(ws, owner);
      expect(statuses(await upload(boss, [{ op: "PATCH", id: theirs, data: { scope: "private" } }])), owner).toEqual(["rejected:forbidden"]);
    }
  });

  it("never deletes a page for good from a device's queue, whoever sends it, and goes on with the rest", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const guest = await person(ws, "guest");
    const [p, q, mine] = [await seed(ws, id("p")), await seed(ws, id("p")), id("p")];
    await upload(owner, [create(mine, ws, { scope: "private" }), { op: "PATCH", id: p, data: { trashed_at: "x" } }, { op: "PATCH", id: mine, data: { trashed_at: "x" } }]);
    const sent = await upload(owner, [{ op: "DELETE", id: p }, { op: "DELETE", id: mine }, { op: "PATCH", id: q, data: { title: "after" } }], { forGood: false });
    expect(statuses(sent)).toEqual(["rejected:forbidden", "rejected:forbidden", "applied"]);
    expect(sent[0]!.reason).toBe("pages are deleted for good from the trash, while online");
    expect(statuses(await upload(guest, [{ op: "DELETE", table: "guest_page", id: `${guest}:${p}` }], { forGood: false }))).toEqual(["rejected:forbidden"]);
    expect([(await pageOf(p))?.trashed, (await pageOf(mine))?.trashed, (await pageOf(q))?.title]).toEqual([true, true, "after"]);
  });

  it("refuses members deleting from the trash, deleting a page that isn't trashed, and a move that makes a cycle", async () => {
    const ws = await workspace();
    const member = await person(ws);
    const owner = await person(ws, "owner");
    const top = await seed(ws, id("p"));
    const child = await seed(ws, id("p"), { parent: top });
    await upload(owner, [{ op: "PATCH", id: child, data: { trashed_at: "x" } }]);
    expect(statuses(await upload(member, [{ op: "DELETE", id: child }]))).toEqual(["rejected:forbidden"]);
    expect(statuses(await upload(owner, [{ op: "DELETE", id: top }]))).toEqual(["rejected:invalid"]);
    await upload(owner, [{ op: "PATCH", id: child, data: { trashed_at: null } }]);
    expect(statuses(await upload(owner, [{ op: "PATCH", id: top, data: { parent_id: child } }, { op: "PATCH", id: top, data: { parent_id: top } }]))).toEqual([
      "rejected:cycle",
      "skipped:dependency",
    ]);
  });

  it("resolves two offline moves that together make a cycle: the second is rejected", async () => {
    const ws = await workspace();
    const [one, two] = [await person(ws), await person(ws)];
    const [a, b] = [await seed(ws, id("p")), await seed(ws, id("p"))];
    expect(statuses(await upload(one, [{ op: "PATCH", id: a, data: { parent_id: b } }], { install: "d1" }))).toEqual(["applied"]);
    expect(statuses(await upload(two, [{ op: "PATCH", id: b, data: { parent_id: a } }], { install: "d2" }))).toEqual(["rejected:cycle"]);
    expect(await pageOf(b)).toMatchObject({ parent_id: null });
  });

  it("gives the same answer for a page that is forbidden, missing, or an id taken in another workspace", async () => {
    const ws = await workspace();
    const elsewhere = await workspace();
    const me = await person(ws);
    const owner = await person(elsewhere, "owner");
    const theirs = await seed(elsewhere, id("p"), { createdBy: owner });
    const results = await each(me, [
      { op: "PATCH", id: theirs, data: { title: "x" } },
      { op: "PATCH", id: id("missing"), data: { title: "x" } },
      create(theirs, ws),
      create(id("p"), elsewhere),
    ]);
    expect(results.map((r) => [r.status, r.reason?.replace(/\S+_\d+/g, "ID")])).toEqual([
      ["rejected:not_found", "page ID not found"],
      ["rejected:not_found", "page ID not found"],
      ["rejected:not_found", "page ID not found"],
      ["rejected:not_found", "workspace not found"],
    ]);
  });

  it("rejects the same opId with a different payload, and a value or column the schema won't take", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const p = id("p");
    await upload(me, [{ ...create(p, ws), opId: "same" }]);
    expect(statuses(await upload(me, [{ ...create(id("p"), ws), opId: "same" }]))).toEqual(["rejected:payload_mismatch"]);
    const results = await each(me, [
      { op: "PATCH", id: p, data: { title: "x".repeat(2_001) } },
      { op: "PATCH", id: p, data: { icon: "" } },
      { op: "PATCH", id: p, data: { sort_key: null } },
      { op: "PATCH", id: p, data: { created_by: "someone" } },
      { op: "PATCH", id: p, data: { owner_id: me } },
      { op: "PATCH", id: p, data: { workspace_id: "w_other" } },
      { op: "PATCH", id: p, data: { scope: "team" } },
      { op: "PATCH", id: p, data: { title: "\ud800" } },
      create(id("p"), ws, { trashed_at: "x" }),
      { op: "PUT", id: id("p"), data: { sort_key: "a" } },
    ]);
    expect(statuses(results)).toEqual(Array(10).fill("rejected:invalid"));
  });

  it("expires operations older than 30 days and refuses ones from the future, and records both", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const results = await upload(me, [
      { ...create(id("p"), ws), createdAt: NOW - MAX_AGE_MS - 1, opId: "old" },
      { ...create(id("p"), ws), createdAt: NOW + MAX_SKEW_MS + 1, opId: "future" },
    ]);
    expect(statuses(results)).toEqual(["expired", "rejected:clock"]);
    const { rows } = await pool.query("SELECT op_id, status FROM app.write_ledger WHERE user_id = $1 ORDER BY op_id", [me]);
    expect(rows).toEqual([
      { op_id: "future", status: "rejected:clock" },
      { op_id: "old", status: "expired" },
    ]);
  });

  it("rolls back everything, ledger included, on a server error, so the retry applies", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const p = id("p");
    const op = { ...create(p, ws), opId: "after_error" };
    const broken = new pg.Pool({ connectionString: db.url, max: 1 });
    const realQuery = pg.Client.prototype.query;
    try {
      let calls = 0;
      const client = await broken.connect();
      client.query = ((...args: Parameters<typeof realQuery>) => {
        if (++calls > 1 && typeof args[0] === "string" && args[0].startsWith("INSERT INTO app.page")) return Promise.reject(new Error("disk full"));
        return (realQuery as (...a: unknown[]) => unknown).apply(client, args);
      }) as typeof client.query;
      client.release();
      await expect(applyUpload(broken, me, parseUpload({ installId: "i1", ops: [raw(op)] }), { now: NOW })).rejects.toThrow("disk full");
    } finally {
      await broken.end();
    }
    expect(await pageOf(p)).toBeUndefined();
    expect(statuses(await upload(me, [op]))).toEqual(["applied"]);
  });
});

describe("edge cases", () => {
  it("makes an upload wait while another transaction holds the workspace's access lock", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended('fw_access:' || $1, 0))", [ws]);
      let done = false;
      const pending = upload(me, [create(id("p"), ws)]).then((r) => {
        done = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 150));
      expect(done).toBe(false);
      await holder.query("COMMIT");
      expect(statuses(await pending)).toEqual(["applied"]);
    } finally {
      holder.release();
    }
  });

  it("serializes the same opId sent twice at once, as from a retry racing the first try: one applies, one is a duplicate", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const op = { ...create(id("p"), ws), opId: "twice" };
    const both = await Promise.all([upload(me, [op]), upload(me, [op])]);
    expect(both.map((r) => r[0]!.status).sort()).toEqual(["applied", "duplicate"]);
  });

  it("doesn't deadlock when two uploads touch two workspaces in opposite orders", async () => {
    const [w1, w2] = [await workspace(), await workspace()];
    const me = await person(w1);
    await join(w2, me, "member");
    const runs = Array.from({ length: 10 }, (_, i) =>
      upload(me, i % 2 === 0 ? [create(id("p"), w1), create(id("p"), w2)] : [create(id("p"), w2), create(id("p"), w1)], { install: `d${i}` }),
    );
    expect((await Promise.all(runs)).flat().every((r) => r.status === "applied")).toBe(true);
  });

  it("skips later operations on a row after one on it fails, but not other rows", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const [bad, good] = [id("p"), id("p")];
    const results = await upload(me, [
      create(bad, ws, { title: "x".repeat(3_000) }),
      { op: "PATCH", id: bad, data: { title: "fine" } },
      create(good, ws),
      { op: "PATCH", id: good, data: { title: "fine" } },
    ]);
    expect(statuses(results)).toEqual(["rejected:invalid", "skipped:dependency", "applied", "applied"]);
  });

  it("applies a PATCH whole or not at all: a restore that passes is undone when the move with it is refused", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const top = await seed(ws, id("p"));
    const child = await seed(ws, id("p"), { parent: top });
    await upload(owner, [{ op: "PATCH", id: top, data: { trashed_at: "x" } }]);
    const results = await upload(owner, [
      { op: "PATCH", id: top, data: { trashed_at: null, parent_id: child } },
      { op: "PATCH", id: child, data: { title: "still in the trash, so refused" } },
    ]);
    expect(statuses(results)).toEqual(["rejected:cycle", "rejected:invalid"]);
    expect([(await pageOf(top))!.trashed, (await pageOf(child))!.trashed]).toEqual([true, true]);
  });

  it("treats an operation that changes nothing as applied, and writes nothing for it", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const p = await seed(ws, id("p"));
    const before = (await pool.query("SELECT updated_at FROM app.page WHERE id = $1", [p])).rows[0];
    expect(statuses(await upload(me, [{ op: "PATCH", id: p, data: {} }, { op: "PATCH", id: p, data: { trashed_at: null, parent_id: null } }]))).toEqual(["applied", "applied"]);
    expect((await pool.query("SELECT updated_at FROM app.page WHERE id = $1", [p])).rows[0]).toEqual(before);
  });

  it("deletes a page and creates one with the same id in one upload: the new page starts fresh", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const p = await seed(ws, id("p"));
    await seed(ws, id("p"), { parent: p });
    await upload(owner, [{ op: "PATCH", id: p, data: { trashed_at: "x" } }]);
    expect(statuses(await upload(owner, [{ op: "DELETE", id: p }, create(p, ws, { title: "again" })]))).toEqual(["applied", "applied"]);
    expect(await pageOf(p)).toMatchObject({ title: "again", trashed: false, created_by: owner });
    expect((await pool.query("SELECT count(*)::int AS n FROM app.page WHERE parent_id = $1", [p])).rows[0]).toEqual({ n: 0 });
  });

  it("creates a child before its parent in the same upload only in order: a parent that comes later is not found", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const [parent, child] = [id("p"), id("p")];
    expect(statuses(await upload(me, [create(child, ws, { parent_id: parent }), create(parent, ws)]))).toEqual(["rejected:not_found", "applied"]);
    expect(statuses(await upload(me, [create(child, ws, { parent_id: parent })]))).toEqual(["applied"]);
  });

  it("handles Unicode titles and icons, and a title of exactly the longest length", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const [a, b] = [id("p"), id("p")];
    expect(statuses(await upload(me, [create(a, ws, { title: "Ünïcödé 日本語 👩‍👩‍👧", icon: "👩‍👩‍👧" }), create(b, ws, { title: "y".repeat(2_000) })]))).toEqual(["applied", "applied"]);
    expect(await pageOf(a)).toMatchObject({ title: "Ünïcödé 日本語 👩‍👩‍👧", icon: "👩‍👩‍👧" });
  });

  it("refuses a change that would write more guest rows than one upload may, and leaves the table as it was", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const guests = [await person(ws, "guest"), await person(ws, "guest")];
    const shared = await seed(ws, id("p"));
    for (const g of guests) await share(ws, shared, g, "view");
    const loose = await seed(ws, id("p"));
    const pages = Math.ceil(MAX_GUEST_ROWS_PER_CHANGE / guests.length) + 1;
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key) SELECT $1 || '_' || g, $2, $1, 'a' FROM generate_series(1, $3) AS g", [loose, ws, pages]);
    const results = await upload(owner, [{ op: "PATCH", id: loose, data: { parent_id: shared } }]);
    expect(statuses(results)).toEqual(["rejected:too_large"]);
    expect(results[0]!.reason).toMatch(/at most 20000/);
    expect(await pageOf(loose)).toMatchObject({ parent_id: null });
    expect((await guestTable(ws)).stored).toHaveLength(guests.length);
  }, 60_000);

  it("counts the guest-row cap across a whole upload: two moves under it alone, over it together, are not both applied", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const guests = [await person(ws, "guest"), await person(ws, "guest"), await person(ws, "guest"), await person(ws, "guest")];
    const shared = await seed(ws, id("p"));
    for (const g of guests) await share(ws, shared, g, "view");
    // Each subtree brings 4 guests 3,000 pages: 12,000 rows, under the cap alone and over it with the other.
    const [a, b] = [await seed(ws, id("p")), await seed(ws, id("p"))];
    for (const root of [a, b]) {
      await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key) SELECT $1 || '_' || g, $2, $1, 'a' FROM generate_series(1, 2999) AS g", [root, ws]);
    }
    const results = await upload(owner, [
      { op: "PATCH", id: a, data: { parent_id: shared } },
      { op: "PATCH", id: b, data: { parent_id: shared } },
    ]);
    expect(statuses(results)).toEqual(["applied", "rejected:too_large"]);
    expect(results[1]!.reason).toMatch(/send it in parts/);
    expect((await guestTable(ws)).stored).toHaveLength(guests.length * 3_001);
    expect(statuses(await upload(owner, [{ op: "PATCH", id: b, data: { parent_id: shared } }]))).toEqual(["applied"]);
  }, 120_000);

  it("refuses a change that would let a guest see more pages than the cap, but lets them lose pages", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const guest = await person(ws, "guest");
    const shared = await seed(ws, id("p"));
    await share(ws, shared, guest, "view");
    // The guest sees one page short of the most they may: one here, the rest in another workspace.
    const other = await workspace();
    await join(other, guest, "guest");
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key) SELECT 'cap_' || g, $1, 'a' FROM generate_series(1, $2) AS g", [other, MAX_PAGES_PER_GUEST]);
    await pool.query(
      "INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) SELECT $1 || ':cap_' || g, $1, 'cap_' || g, $2, 'view', '', 'a' FROM generate_series(1, $3) AS g",
      [guest, other, MAX_PAGES_PER_GUEST - 2],
    );
    expect(statuses(await upload(owner, [create(id("p"), ws, { parent_id: shared })]))).toEqual(["applied"]);
    expect(statuses(await upload(owner, [create(id("p"), ws, { parent_id: shared })]))).toEqual(["rejected:too_large"]);
    const child = (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE parent_id = $1", [shared])).rows[0]!.id;
    expect(statuses(await upload(owner, [{ op: "PATCH", id: child, data: { parent_id: null } }]))).toEqual(["applied"]);
  }, 60_000);

  // About 1 s locally and 4-5 s on a hosted runner. With both PowerSync services up beside the row-sync spike's suite,
  // each decoding all of the database's WAL, CI measured 9.9 s (#33) and 11.1 s (#35), and 22.9 s on a cold run of
  // every suite (#43). Each operation copied the workspace's whole page map then; since #43 a change shares the pages
  // it doesn't touch (packages/access, pagemap.ts), and the upload takes about 0.1 s locally instead of 0.6 s.
  it("applies 1,000 operations in one request on a 10,000-page workspace in 20 seconds at most", async () => {
    const ws = await workspace();
    const me = await person(ws);
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key) SELECT 'big_' || g, $1, 'a' FROM generate_series(1, 10000) AS g", [ws]);
    const ops = Array.from({ length: 1_000 }, (_, i): RawOp => ({ op: "PATCH", id: `big_${i + 1}`, data: { title: `t${i}` } }));
    const started = performance.now();
    const results = await upload(me, ops);
    expect(results.every((r) => r.status === "applied")).toBe(true);
    expect(performance.now() - started).toBeLessThan(20_000);
    expect(await pageOf("big_1000")).toMatchObject({ title: "t999" });
  }, 60_000);

  it("prunes ledger entries older than the ledger keeps them, and only those", async () => {
    const me = await person(null);
    await pool.query(
      `INSERT INTO app.write_ledger (user_id, install_id, op_id, hash, status, created_at)
       VALUES ($1, 'i', 'old', repeat('a', 64), 'applied', now() - make_interval(days => $2 + 1)),
              ($1, 'i', 'kept', repeat('a', 64), 'applied', now() - make_interval(days => $2 - 1))`,
      [me, LEDGER_DAYS],
    );
    expect(await pruneLedger(pool, { batch: 1 })).toBeGreaterThanOrEqual(1);
    expect((await pool.query("SELECT op_id FROM app.write_ledger WHERE user_id = $1", [me])).rows).toEqual([{ op_id: "kept" }]);
  });
});
