import { MAX_GUEST_ROWS_PER_CHANGE, type Role } from "@workspace/access";
import { ACCESS_CHANNEL } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import { afterAll, describe, expect, it } from "vitest";
import { refreshGuestRows } from "../upload/guests.ts";
import { lockWorkspaces } from "../upload/store.ts";
import { deleteForGood, DELETION_DAYS, lookAtPage, lookAtTrash, MAX_BREAKS, pruneDeletions, TrashError, type TrashCode } from "./trash.ts";

/**
 * Deleting pages in the trash for good (docs/design/delete-for-good.md, part 2; decision 0164): what a look says, and
 * that a deletion takes only what was looked at, from whoever may delete it, and leaves everything else.
 */
const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const DAY = 86_400_000;

async function workspace(): Promise<string> {
  const ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  return ws;
}
async function person(ws: string, role: Role): Promise<string> {
  const user = id("u");
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [ws, user, role]);
  return user;
}
type Made = { under?: string | null; kind?: "page" | "database" | "row"; owner?: string; title?: string; trashed?: string | null };
async function page(ws: string, { under = null, kind = "page", owner, title, trashed = null }: Made = {}): Promise<string> {
  const p = id("p");
  await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key, kind, scope, owner_id, created_by, title, trashed_at) VALUES ($1, $2, $3, 'a', $4, $5, $6, $6, $7, $8)", [
    p, ws, under, kind, owner === undefined ? "workspace" : "private", owner ?? null, title ?? p, trashed,
  ]);
  return p;
}
const T = "2026-12-20T10:00:00.123456Z";
const trash = (at: string | null, ...ids: string[]) => pool.query("UPDATE app.page SET trashed_at = $1 WHERE id = ANY($2)", [at, ids]);
const there = async (...ids: string[]) => (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE id = ANY($1)", [ids])).rows.map((r) => r.id).sort();
const file = async (ws: string, pageId: string, shownOn: string[] = []): Promise<string> => {
  const a = id("a").padEnd(24, "x");
  await pool.query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, name, media_type, size) VALUES ($1, $2, $3, $4, 'x.png', 'image/png', 1)", [a, ws, pageId, String(n).padStart(64, "0")]);
  for (const p of shownOn) await pool.query("INSERT INTO app.attachment_shown (attachment_id, page_id) VALUES ($1, $2)", [a, p]);
  return a;
};
const relation = async (ws: string, from: string, to: string, deletedAt: string | null = null) => {
  const p = id("p").padEnd(24, "_");
  await pool.query("INSERT INTO app.database_property (id, database_id, workspace_id, position, property) VALUES ($1, $2, $3, 'a', $4)", [p, from, ws, { id: p, name: "Link", version: 0, deletedAt, type: "relation", targetDatabaseId: to }]);
  return p;
};
const link = async (ws: string, property: string, database: string, from: string, to: string) => {
  await pool.query("INSERT INTO app.relation_edge (id, property_id, database_id, workspace_id, from_row, to_row) VALUES ($1, $2, $3, $4, $5, $6)", [id("e"), property, database, ws, from, to]);
};
const records = async (ws: string) => (await pool.query("SELECT user_id, page_id, pages FROM app.page_deletion WHERE workspace_id = $1 ORDER BY id", [ws])).rows;
async function refused(work: Promise<unknown>): Promise<[TrashCode, number]> {
  const error = await work.then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(TrashError);
  return [(error as TrashError).code, (error as TrashError).status];
}
/** An owner, and a page in the trash with a page, a table and two rows inside it, one of them put there before. */
async function launch() {
  const ws = await workspace();
  const owner = await person(ws, "owner");
  const top = await page(ws, { title: "Launch plan", trashed: T });
  const child = await page(ws, { under: top, trashed: T });
  const table = await page(ws, { under: child, kind: "database", trashed: T });
  const rows = [await page(ws, { under: table, kind: "row", trashed: "2026-12-01T00:00:00Z" }), await page(ws, { under: table, kind: "row", trashed: T })];
  return { ws, me: { userId: owner, workspaceId: ws }, owner, top, child, table, rows, all: [top, child, table, ...rows] };
}

describe("positive", () => {
  it("counts what is inside, then deletes it all, records who did, and tells open pages", async () => {
    const w = await launch();
    const stays = await page(w.ws);
    const look = await lookAtPage(pool, w.me, w.top);
    expect(look).toEqual({ mark: expect.stringMatching(/^[\w-]{43}$/), pages: 1, tables: 1, rows: 2, files: 0, breaks: [], moreBreaks: 0 });
    const heard: string[] = [];
    const listener = await pool.connect();
    listener.on("notification", (m) => heard.push(m.payload ?? ""));
    await listener.query(`LISTEN ${ACCESS_CHANNEL}`);
    try {
      expect(await deleteForGood(pool, w.me, w.top, look.mark)).toEqual({ deleted: 5 });
      await listener.query("SELECT 1");
    } finally {
      listener.release(true);
    }
    expect(heard.flatMap((h) => (JSON.parse(h) as { p?: string[] }).p ?? []).sort()).toEqual([...w.all].sort());
    expect(await there(...w.all, stays)).toEqual([stays]);
    expect(await records(w.ws)).toEqual([{ user_id: w.owner, page_id: w.top, pages: 5 }]);
  });

  it("lets owners and admins delete the workspace's pages, and everyone their own Private ones, a guest who was a member too", async () => {
    const ws = await workspace();
    for (const role of ["owner", "admin"] as const) {
      const me = { userId: await person(ws, role), workspaceId: ws };
      const p = await page(ws, { trashed: T });
      expect(await deleteForGood(pool, me, p, (await lookAtPage(pool, me, p)).mark), role).toEqual({ deleted: 1 });
    }
    for (const role of ["owner", "admin", "member", "guest"] as const) {
      const me = { userId: await person(ws, role), workspaceId: ws };
      const p = await page(ws, { owner: me.userId, trashed: T });
      expect((await lookAtTrash(pool, me, "private")).lines.map((l) => l.id), role).toEqual([p]);
      expect(await deleteForGood(pool, me, p, (await lookAtPage(pool, me, p)).mark), role).toEqual({ deleted: 1 });
      expect(await there(p), role).toEqual([]);
    }
  });

  it("lists the whole trash, latest first, each line with a mark that deletes it, and totals of everything", async () => {
    const w = await launch();
    const now = Date.parse("2026-12-26T12:00:00Z");
    const old = await page(w.ws, { title: "Old", trashed: "2026-12-19T11:59:59Z" });
    const live = await page(w.ws, { kind: "database" });
    const row = await page(w.ws, { under: live, kind: "row", title: "A row", trashed: "2026-12-26T09:00:00Z" });
    const look = await lookAtTrash(pool, w.me, "workspace", now);
    expect(look.lines.map((l) => [l.id, l.title])).toEqual([[row, "A row"], [w.top, "Launch plan"], [old, "Old"]]);
    expect(look).toMatchObject({ pages: 3, tables: 1, rows: 3, recent: 2 });
    for (const line of look.lines) await deleteForGood(pool, w.me, line.id, line.mark);
    expect(await there(...w.all, old, row, live)).toEqual([live]);
    expect(await lookAtTrash(pool, w.me, "workspace", now)).toEqual({ lines: [], recent: 0, pages: 0, tables: 0, rows: 0, files: 0, breaks: [], moreBreaks: 0 });
  });

  it("counts files that pages which stay show too, and names tables whose links stop working", async () => {
    const w = await launch();
    const stays = await page(w.ws);
    const [kept, , only] = [await file(w.ws, w.top, [stays, w.child]), await file(w.ws, w.child, [w.top]), await file(w.ws, stays, [w.top])];
    const [tasks, gone, alsoTrashed] = [await page(w.ws, { kind: "database", title: "Tasks" }), await page(w.ws, { kind: "database", title: "No longer" }), await page(w.ws, { kind: "database", title: "Trashed", trashed: T })];
    await relation(w.ws, tasks, w.table);
    await relation(w.ws, tasks, w.table);
    await relation(w.ws, gone, w.table, T);
    await relation(w.ws, alsoTrashed, w.table);
    await relation(w.ws, w.table, w.table);
    const look = await lookAtPage(pool, w.me, w.top);
    expect(look).toMatchObject({ files: 1, breaks: ["Tasks"], moreBreaks: 0 });
    await deleteForGood(pool, w.me, w.top, look.mark);
    expect((await pool.query("SELECT id, page_id FROM app.attachment WHERE id = ANY($1) ORDER BY id", [[kept, only]])).rows).toEqual([{ id: kept, page_id: null }, { id: only, page_id: stays }].sort((a, b) => (a.id < b.id ? -1 : 1)));
  });

  it("takes links to a deleted row with it, whichever end it's at, and leaves the rows at the other", async () => {
    const ws = await workspace();
    const me = { userId: await person(ws, "admin"), workspaceId: ws };
    const [a, b] = [await page(ws, { kind: "database" }), await page(ws, { kind: "database" })];
    const [a1, a2, b1] = [await page(ws, { under: a, kind: "row" }), await page(ws, { under: a, kind: "row" }), await page(ws, { under: b, kind: "row" })];
    const [ab, ba] = [await relation(ws, a, b), await relation(ws, b, a)];
    await link(ws, ab, a, a1, b1);
    await link(ws, ab, a, a2, b1);
    await link(ws, ba, b, b1, a1);
    await trash(T, a1);
    const look = await lookAtPage(pool, me, a1);
    expect(look).toMatchObject({ pages: 0, tables: 0, rows: 0, breaks: [] });
    await deleteForGood(pool, me, a1, look.mark);
    expect((await pool.query("SELECT from_row, to_row FROM app.relation_edge WHERE workspace_id = $1", [ws])).rows).toEqual([{ from_row: a2, to_row: b1 }]);
    expect(await there(a, a2, b, b1)).toEqual([a, a2, b, b1].sort());
  });

  it("takes the page out of the results of the imports that made it, and leaves the rest of them", async () => {
    const w = await launch();
    const other = await page(w.ws, { title: "Other" });
    const top = [{ id: w.top, title: "Launch plan", kind: "page" }, { id: other, title: "Other", kind: "page" }];
    const job = () => id("j").padEnd(18, "0");
    const [both, only, none, picked] = [job(), job(), job(), job()];
    // Named only among the pages picked out of it (decision 0198).
    const look = [{ ...top[0], links: 2, tables: 0, changed: 0, rows: 0 }];
    const fix = [{ label: "Pictures", plain: null, count: 3, pages: top, files: ["a.md"], more: 0 }];
    for (const [job, result] of [[both, { counts: { pages: 2 }, left: [], top }], [only, { top: [top[0]] }], [none, null], [picked, { top: [], look, fix }]] as const) {
      await pool.query("INSERT INTO app.import_job (id, workspace_id, destination, source_key, state, result) VALUES ($1, $2, 'top', $1, 'done', $3)", [job, w.ws, result]);
    }
    await deleteForGood(pool, w.me, w.top, (await lookAtPage(pool, w.me, w.top)).mark);
    const results = new Map((await pool.query<{ id: string; result: unknown }>("SELECT id, result FROM app.import_job WHERE workspace_id = $1", [w.ws])).rows.map((r) => [r.id, r.result]));
    expect(results).toEqual(new Map<string, unknown>([[both, { counts: { pages: 2 }, left: [], top: [top[1]] }], [only, { top: [] }], [none, null], [picked, { top: [], look: [], fix: [{ ...fix[0], pages: [top[1]] }] }]]));
  });
});

describe("negative", () => {
  it("refuses members and guests the workspace's pages, and says nothing of pages they can't see", async () => {
    const w = await launch();
    const mark = (await lookAtPage(pool, w.me, w.top)).mark;
    const secret = await page(w.ws, { owner: w.owner, trashed: T });
    const own = (await lookAtPage(pool, w.me, secret)).mark;
    for (const role of ["member", "guest", "admin"] as const) {
      const me = { userId: await person(w.ws, role), workspaceId: w.ws };
      // Someone else's Private page isn't there for anyone, an admin included.
      expect(await refused(lookAtPage(pool, me, secret)), role).toEqual(["missing", 404]);
      expect(await deleteForGood(pool, me, secret, own), role).toEqual({ deleted: 0 });
      expect((await lookAtTrash(pool, me, "private")).lines, role).toEqual([]);
      if (role === "admin") {
        expect((await lookAtTrash(pool, me, "workspace")).lines.map((l) => l.id)).toEqual([w.top]);
        continue;
      }
      expect(await refused(lookAtTrash(pool, me, "workspace")), role).toEqual(["forbidden", 403]);
      if (role === "guest") {
        await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'edit')", [w.top, me.userId]);
      }
      expect(await refused(lookAtPage(pool, me, w.top)), role).toEqual(["forbidden", 403]);
      expect(await refused(deleteForGood(pool, me, w.top, mark)), role).toEqual(["forbidden", 403]);
    }
    expect(await there(...w.all, secret)).toEqual([...w.all, secret].sort());
    expect(await records(w.ws)).toEqual([]);
  });

  it("refuses a page restored since the look, or restored and trashed again, or with something in it restored, added or taken out", async () => {
    const w = await launch();
    const mark = async () => (await lookAtPage(pool, w.me, w.top)).mark;
    const first = await mark();
    await trash(null, w.top, w.child, w.table, w.rows[1]!);
    expect(await refused(lookAtPage(pool, w.me, w.top))).toEqual(["restored", 409]);
    expect(await refused(deleteForGood(pool, w.me, w.top, first))).toEqual(["restored", 409]);
    await trash("2026-12-20T10:00:00.123457Z", w.top, w.child, w.table, w.rows[1]!);
    expect(await refused(deleteForGood(pool, w.me, w.top, first))).toEqual(["changed", 409]);

    let before = await mark();
    await trash(null, w.rows[0]!);
    expect(await refused(deleteForGood(pool, w.me, w.top, before))).toEqual(["changed", 409]);
    before = await mark();
    const added = await page(w.ws, { under: w.child, trashed: T });
    expect(await refused(deleteForGood(pool, w.me, w.top, before))).toEqual(["changed", 409]);
    before = await mark();
    await pool.query("UPDATE app.page SET parent_id = NULL WHERE id = $1", [added]);
    expect(await refused(deleteForGood(pool, w.me, w.top, before))).toEqual(["changed", 409]);
    expect(await there(...w.all, added)).toEqual([...w.all, added].sort());
    expect(await records(w.ws)).toEqual([]);
    expect(await deleteForGood(pool, w.me, w.top, await mark())).toEqual({ deleted: 5 });
  });

  it("doesn't name, or count, a table in someone else's Private section that links to one that goes", async () => {
    const w = await launch();
    const other = await person(w.ws, "member");
    const theirs = await page(w.ws, { kind: "database", owner: other, title: "Salaries" });
    // As an older move could leave it; one can't be made across sections now.
    await relation(w.ws, theirs, w.table);
    expect(await lookAtPage(pool, w.me, w.top)).toMatchObject({ breaks: [], moreBreaks: 0 });
    expect(await lookAtTrash(pool, w.me, "workspace")).toMatchObject({ breaks: [], moreBreaks: 0 });
  });

  it("refuses a tree shared with too many guests, says what to do, and leaves it whole", async () => {
    const ws = await workspace();
    const me = { userId: await person(ws, "owner"), workspaceId: ws };
    const guests = 21;
    const top = await page(ws, { trashed: T });
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key, trashed_at) SELECT $1 || '_' || g, $2, $1, 'a', $3 FROM generate_series(1, $4::int) g", [top, ws, T, Math.ceil(MAX_GUEST_ROWS_PER_CHANGE / guests)]);
    const client = await pool.connect();
    try {
      for (let i = 0; i < guests; i++) await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'view')", [top, await person(ws, "guest")]);
      await refreshGuestRows(client, ws, [top]);
      await client.query(
        `INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, icon, parent_id, sort_key, trashed_at)
         SELECT s.user_id || ':' || p.id, s.user_id, p.id, p.workspace_id, 'view', p.title, p.icon, p.parent_id, p.sort_key, p.trashed_at FROM app.page p, app.page_share s WHERE p.workspace_id = $1 AND s.page_id = $2 ON CONFLICT DO NOTHING`,
        [ws, top],
      );
    } finally {
      client.release();
    }
    const { mark } = await lookAtPage(pool, me, top);
    const error = await deleteForGood(pool, me, top, mark).catch((e: TrashError) => e);
    expect(error).toMatchObject({ code: "guests", status: 409, message: expect.stringContaining("stop sharing it") });
    expect(await there(top)).toEqual([top]);
    expect(await records(ws)).toEqual([]);
  }, 60_000);

  it("doesn't take a page of another workspace, however it's asked for", async () => {
    const w = await launch();
    const elsewhere = await workspace();
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [elsewhere, w.owner]);
    const { mark } = await lookAtPage(pool, w.me, w.top);
    const there2 = { userId: w.owner, workspaceId: elsewhere };
    expect(await refused(lookAtPage(pool, there2, w.top))).toEqual(["missing", 404]);
    expect(await deleteForGood(pool, there2, w.top, mark)).toEqual({ deleted: 0 });
    expect(await there(w.top)).toEqual([w.top]);
  });

  it("refuses someone removed, or made a member, since they looked", async () => {
    const w = await launch();
    const admin = { userId: await person(w.ws, "admin"), workspaceId: w.ws };
    const { mark } = await lookAtPage(pool, admin, w.top);
    await pool.query("UPDATE app.workspace_member SET role = 'member' WHERE user_id = $1", [admin.userId]);
    expect(await refused(deleteForGood(pool, admin, w.top, mark))).toEqual(["forbidden", 403]);
    await pool.query("UPDATE app.workspace_member SET role = 'admin', removed_at = now() WHERE user_id = $1", [admin.userId]);
    expect(await deleteForGood(pool, admin, w.top, mark)).toEqual({ deleted: 0 });
    expect(await there(...w.all)).toEqual([...w.all].sort());
  });
});

describe("edge cases", () => {
  it("counts a page that had gone as done: asked again, and by two people at once", async () => {
    const w = await launch();
    const admin = { userId: await person(w.ws, "admin"), workspaceId: w.ws };
    const { mark } = await lookAtPage(pool, w.me, w.top);
    const answers = await Promise.all([deleteForGood(pool, w.me, w.top, mark), deleteForGood(pool, admin, w.top, mark)]);
    expect(answers.map((a) => a.deleted).sort()).toEqual([0, 5]);
    expect(await deleteForGood(pool, w.me, w.top, mark)).toEqual({ deleted: 0 });
    expect(await records(w.ws)).toHaveLength(1);
  });

  it("decides under the workspace's lock: a restore that got there first is kept", async () => {
    const w = await launch();
    const { mark } = await lookAtPage(pool, w.me, w.top);
    const client = await pool.connect();
    await client.query("BEGIN");
    await lockWorkspaces(client, [w.ws]);
    const deleting = refused(deleteForGood(pool, w.me, w.top, mark));
    await expect.poll(async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rowCount, { timeout: 4_000 }).toBeGreaterThan(0);
    await client.query("UPDATE app.page SET trashed_at = NULL WHERE id = ANY($1)", [w.all]);
    await client.query("COMMIT");
    client.release();
    expect(await deleting).toEqual(["restored", 409]);
    expect(await there(...w.all)).toEqual([...w.all].sort());
  });

  it("a rename, or a trashing elsewhere, isn't a change to what goes", async () => {
    const w = await launch();
    const { mark } = await lookAtPage(pool, w.me, w.top);
    await pool.query("UPDATE app.page SET title = 'New name', sort_key = 'z' WHERE id = $1", [w.child]);
    const later = await page(w.ws, { trashed: T });
    expect(await deleteForGood(pool, w.me, w.top, mark)).toEqual({ deleted: 5 });
    expect(await there(later)).toEqual([later]);
  });

  it("empties only what was listed: a page trashed since stays, and a line put inside another goes with neither", async () => {
    const w = await launch();
    const look = await lookAtTrash(pool, w.me, "workspace");
    const later = await page(w.ws, { trashed: T });
    for (const line of look.lines) await deleteForGood(pool, w.me, line.id, line.mark);
    expect((await lookAtTrash(pool, w.me, "workspace")).lines.map((l) => l.id)).toEqual([later]);
  });

  it("lists a page whose parent isn't in the trash, and none that is inside one that is, whatever they were put there with", async () => {
    const ws = await workspace();
    const me = { userId: await person(ws, "owner"), workspaceId: ws };
    const live = await page(ws);
    const under = await page(ws, { under: live, trashed: T });
    const inner = await page(ws, { under, trashed: "2026-12-01T00:00:00Z" });
    const mine = await page(ws, { owner: me.userId, trashed: T });
    expect((await lookAtTrash(pool, me, "workspace")).lines.map((l) => l.id)).toEqual([under]);
    expect((await lookAtTrash(pool, me, "private")).lines.map((l) => l.id)).toEqual([mine]);
    // A page inside can be asked for by itself: it's in the trash too.
    expect(await deleteForGood(pool, me, inner, (await lookAtPage(pool, me, inner)).mark)).toEqual({ deleted: 1 });
    expect(await there(live, under, inner)).toEqual([live, under].sort());
  });

  it("names the first tables that stop working, in order, and counts the rest", async () => {
    const w = await launch();
    for (let i = MAX_BREAKS + 2; i > 0; i--) await relation(w.ws, await page(w.ws, { kind: "database", title: `Table ${i}` }), w.table);
    expect(await lookAtPage(pool, w.me, w.top)).toMatchObject({ breaks: ["Table 1", "Table 2", "Table 3", "Table 4", "Table 5"], moreBreaks: 2 });
  });

  it("keeps the record when the person's account goes, forgets it after 90 days, and loses it with the workspace", async () => {
    const w = await launch();
    await deleteForGood(pool, w.me, w.top, (await lookAtPage(pool, w.me, w.top)).mark);
    await pool.query(`DELETE FROM auth."user" WHERE id = $1`, [w.owner]);
    expect(await records(w.ws)).toEqual([{ user_id: null, page_id: w.top, pages: 5 }]);
    await pool.query("UPDATE app.page_deletion SET at = now() - make_interval(days => $2) + interval '1 minute' WHERE workspace_id = $1", [w.ws, DELETION_DAYS]);
    await pruneDeletions(pool);
    expect(await records(w.ws)).toHaveLength(1);
    await pool.query("UPDATE app.page_deletion SET at = at - interval '2 minutes' WHERE workspace_id = $1", [w.ws]);
    expect(await pruneDeletions(pool)).toBe(1);
    expect(await records(w.ws)).toEqual([]);

    const v = await launch();
    await deleteForGood(pool, v.me, v.top, (await lookAtPage(pool, v.me, v.top)).mark, Date.now() - DAY);
    await pool.query("DELETE FROM app.workspace WHERE id = $1", [v.ws]);
    expect(await records(v.ws)).toEqual([]);
  });

  it("deletes a page with pages 500 deep, and empties 120 lines one by one", async () => {
    const ws = await workspace();
    const me = { userId: await person(ws, "owner"), workspaceId: ws };
    const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${ws}${prefix}${i}`);
    const deep = names("d", 500);
    const flat = names("f", 120);
    const insert = "INSERT INTO app.page (id, workspace_id, parent_id, sort_key, scope, title, trashed_at) SELECT i, $2, p, 'a', 'workspace', i, $4 FROM unnest($1::text[], $3::text[]) AS t(i, p)";
    await pool.query(insert, [deep, ws, [null, ...deep.slice(0, -1)], T]);
    await pool.query(insert, [flat, ws, flat.map(() => null), T]);
    const look = await lookAtTrash(pool, me, "workspace");
    expect([look.lines.length, look.pages]).toEqual([121, 620]);
    for (const line of look.lines) expect(await deleteForGood(pool, me, line.id, line.mark)).toEqual({ deleted: line.id === deep[0] ? 500 : 1 });
    expect(await there(...deep, ...flat)).toEqual([]);
    expect(await lookAtTrash(pool, me, "workspace")).toMatchObject({ lines: [], pages: 0, recent: 0 });
  });

  it("undoes all of it when recording it fails", async () => {
    const w = await launch();
    const { mark } = await lookAtPage(pool, w.me, w.top);
    await pool.query("ALTER TABLE app.page_deletion ADD CONSTRAINT broken CHECK (pages <> 5) NOT VALID");
    try {
      await expect(deleteForGood(pool, w.me, w.top, mark)).rejects.toMatchObject({ code: "23514" });
      expect(await there(...w.all)).toEqual([...w.all].sort());
    } finally {
      await pool.query("ALTER TABLE app.page_deletion DROP CONSTRAINT broken");
    }
    expect(await deleteForGood(pool, w.me, w.top, mark)).toEqual({ deleted: 5 });
  });
});
