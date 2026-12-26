import { MAX_PAGES_PER_GUEST, oracleGuestRows, sortRows, type GuestRow, type Role } from "@workspace/access";
import { ACCESS_CHANNEL } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { applyUpload, type Result } from "./apply.ts";
import { parseUpload } from "./parse.ts";
import { guestRowsOf, loadWorld } from "./store.ts";
import { deleteForGood, lookAtPage } from "../trash/trash.ts";

/**
 * Shares, role changes and removals through the write endpoint, against Postgres (docs/design/m2-sync.md, "Writes";
 * M2 PR 8b). After every write the stored guest table must equal the from-scratch oracle, and every rule a guest, a
 * member, a removed member or a stranger must not break is attempted directly against the endpoint.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const NOW = Date.UTC(2026, 11, 8, 12);

async function workspace(): Promise<string> {
  const ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  return ws;
}

async function person(ws: string | null, role: Role = "member", removed = false): Promise<string> {
  const user = id("u");
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  if (ws !== null) {
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END)", [ws, user, role, removed]);
  }
  return user;
}

async function seed(ws: string, pageId: string, extra: { parent?: string; createdBy?: string; owner?: string } = {}): Promise<string> {
  await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key, created_by, scope, owner_id) VALUES ($1, $2, $3, 'a', $4, $5, $6)", [
    pageId,
    ws,
    extra.parent ?? null,
    extra.createdBy ?? null,
    extra.owner === undefined ? "workspace" : "private",
    extra.owner ?? null,
  ]);
  return pageId;
}

/** A link straight into its table, as PR 12's endpoint will make them. */
async function link(ws: string, pageId: string, by: string): Promise<string> {
  const linkId = id("l");
  await pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, created_by) VALUES ($1, $2, $3, $4)", [linkId, pageId, ws, by]);
  await pool.query("INSERT INTO app.page_link_token (link_id, token_hash) VALUES ($1, md5($1) || md5($1))", [linkId]);
  return linkId;
}

type RawOp = { op: "PUT" | "PATCH" | "DELETE"; table: "page_share" | "workspace_member" | "page"; id: string; data?: Record<string, unknown>; keepLinks?: string[]; opId?: string };
let opCount = 0;
const raw = (o: RawOp) => ({
  op: o.op,
  table: o.table,
  id: o.id,
  ...(o.data === undefined ? {} : { data: o.data }),
  metadata: JSON.stringify({ opId: o.opId ?? `op_${++opCount}`, createdAt: NOW - 1000, ...(o.keepLinks === undefined ? {} : { keepLinks: o.keepLinks }) }),
});

async function upload(actor: string, ops: RawOp[]): Promise<Result[]> {
  return (await applyUpload(pool, actor, parseUpload({ installId: "i1", ops: ops.map(raw) }), { now: NOW })).results;
}
const statuses = (results: Result[]) => results.map((r) => r.status);
async function each(actor: string, ops: RawOp[]): Promise<Result[]> {
  const out: Result[] = [];
  for (const op of ops) out.push(...(await upload(actor, [op])));
  return out;
}

const share = (user: string, pageId: string, level: "view" | "edit" | null): RawOp =>
  level === null ? { op: "DELETE", table: "page_share", id: `${user}:${pageId}` } : { op: "PUT", table: "page_share", id: `${user}:${pageId}`, data: { page_id: pageId, user_id: user, level } };
const setRole = (user: string, ws: string, role: Role | null, keepLinks?: string[]): RawOp => ({
  ...(role === null ? { op: "DELETE" as const } : { op: "PATCH" as const, data: { role } }),
  table: "workspace_member",
  id: `${user}:${ws}`,
  ...(keepLinks === undefined ? {} : { keepLinks }),
});

async function guestTable(ws: string): Promise<{ stored: GuestRow[]; oracle: GuestRow[] }> {
  const ids = (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1", [ws])).rows.map((r) => r.id);
  const stored = sortRows(await guestRowsOf(pool as unknown as pg.ClientBase, ids));
  return { stored, oracle: oracleGuestRows(await loadWorld(pool as unknown as pg.ClientBase, [ws])) };
}
async function expectOracle(ws: string): Promise<GuestRow[]> {
  const { stored, oracle } = await guestTable(ws);
  expect(stored).toEqual(oracle);
  return stored;
}

const shares = async (pageId: string) => (await pool.query("SELECT id, user_id, level FROM app.page_share WHERE page_id = $1 ORDER BY user_id", [pageId])).rows;
const memberOf = async (ws: string, user: string) =>
  (await pool.query("SELECT id, role, removed_at IS NOT NULL AS removed FROM app.workspace_member WHERE workspace_id = $1 AND user_id = $2", [ws, user])).rows[0];
const linkOf = async (linkId: string) => (await pool.query("SELECT created_by, revoked_at IS NOT NULL AS revoked FROM app.page_link WHERE id = $1", [linkId])).rows[0];

/** What apps/sync hears while `f` runs. */
async function heard(f: () => Promise<unknown>): Promise<string[]> {
  const out: string[] = [];
  const listener = new pg.Client({ connectionString: db.url });
  await listener.connect();
  listener.on("notification", (m) => out.push(m.payload ?? ""));
  await listener.query(`LISTEN ${ACCESS_CHANNEL}`);
  try {
    await f();
    await listener.query("SELECT 1");
    return out;
  } finally {
    await listener.end();
  }
}

describe("positive", () => {
  it("shares a page with a guest, changes the level and unshares it, keeping the guest table equal to the oracle", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const guest = await person(ws, "guest");
    const top = await seed(ws, id("p"));
    const child = await seed(ws, id("p"), { parent: top });

    expect(statuses(await upload(me, [share(guest, top, "view")]))).toEqual(["applied"]);
    expect(await shares(top)).toEqual([{ id: `${guest}:${top}`, user_id: guest, level: "view" }]);
    expect((await expectOracle(ws)).map((r) => [r.pageId, r.level])).toEqual(expect.arrayContaining([[top, "view"], [child, "view"]]));

    expect(statuses(await upload(me, [{ op: "PATCH", table: "page_share", id: `${guest}:${top}`, data: { level: "edit" } }]))).toEqual(["applied"]);
    expect((await expectOracle(ws)).map((r) => r.level)).toEqual(["edit", "edit"]);

    expect(statuses(await upload(me, [share(guest, top, null)]))).toEqual(["applied"]);
    expect(await shares(top)).toEqual([]);
    expect(await expectOracle(ws)).toEqual([]);
  });

  it("changes a role, and tells apps/sync about the person each time their access changes", async () => {
    const ws = await workspace();
    const admin = await person(ws, "admin");
    const other = await person(ws);
    const page = await seed(ws, id("p"));
    const notices = await heard(async () => {
      await upload(admin, [setRole(other, ws, "guest")]);
      await upload(admin, [share(other, page, "view")]);
      await upload(admin, [setRole(other, ws, "member")]);
    });
    expect(notices).toEqual(Array(3).fill(JSON.stringify({ u: [other] })));
    expect(await memberOf(ws, other)).toEqual({ id: `${other}:${ws}`, role: "member", removed: false });
    await expectOracle(ws);
  });

  it("removes a guest: their rows go, their shares stay for a re-invite, and their device is told", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const guest = await person(ws, "guest");
    const page = await seed(ws, id("p"));
    await upload(owner, [share(guest, page, "edit")]);
    expect(await expectOracle(ws)).toHaveLength(1);
    const notices = await heard(() => upload(owner, [setRole(guest, ws, null)]));
    expect(notices).toEqual([JSON.stringify({ u: [guest] })]);
    expect(await memberOf(ws, guest)).toMatchObject({ removed: true, role: "guest" });
    expect(await shares(page)).toHaveLength(1);
    expect(await expectOracle(ws)).toEqual([]);
  });

  it("revokes the links of someone removed, except those an admin keeps, which become the admin's", async () => {
    const ws = await workspace();
    const admin = await person(ws, "admin");
    const leaver = await person(ws);
    const page = await seed(ws, id("p"));
    const [kept, dropped] = [await link(ws, page, leaver), await link(ws, page, leaver)];
    const theirs = await link(ws, page, admin);
    expect(statuses(await upload(admin, [setRole(leaver, ws, null, [kept])]))).toEqual(["applied"]);
    expect(await linkOf(kept)).toEqual({ created_by: admin, revoked: false });
    expect(await linkOf(dropped)).toEqual({ created_by: leaver, revoked: true });
    expect(await linkOf(theirs)).toEqual({ created_by: admin, revoked: false });
  });

  it("lets anyone leave, and a member made a guest lose their links too", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const leaver = await person(ws);
    const demoted = await person(ws);
    const page = await seed(ws, id("p"));
    const l = await link(ws, page, demoted);
    expect(statuses(await upload(leaver, [setRole(leaver, ws, null)]))).toEqual(["applied"]);
    expect(statuses(await upload(owner, [setRole(demoted, ws, "guest")]))).toEqual(["applied"]);
    expect(await memberOf(ws, leaver)).toMatchObject({ removed: true });
    expect(await linkOf(l)).toEqual({ created_by: demoted, revoked: true });
  });
});

describe("negative", () => {
  it("refuses a guest's shares and role changes, and hides other guests from them", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const guest = await person(ws, "guest");
    const otherGuest = await person(ws, "guest");
    const member = await person(ws);
    const page = await seed(ws, id("p"));
    await upload(owner, [share(guest, page, "edit")]);
    const before = await guestTable(ws);
    const results = await each(guest, [
      share(otherGuest, page, "view"),
      share(member, page, "view"),
      setRole(member, ws, "guest"),
      setRole(otherGuest, ws, null),
      setRole(otherGuest, ws, "member"),
    ]);
    expect(statuses(results)).toEqual(["rejected:forbidden", "rejected:forbidden", "rejected:forbidden", "rejected:not_found", "rejected:not_found"]);
    expect(await guestTable(ws)).toEqual(before);
    expect(await memberOf(ws, otherGuest)).toMatchObject({ role: "guest", removed: false });
  });

  it("refuses members changing others, admins changing owners, and the last owner leaving", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const admin = await person(ws, "admin");
    const member = await person(ws);
    const other = await person(ws);
    const results = await each(member, [setRole(other, ws, "guest"), setRole(other, ws, null), setRole(member, ws, "admin")]);
    expect(statuses(results)).toEqual(["rejected:forbidden", "rejected:forbidden", "rejected:forbidden"]);
    expect(statuses(await each(admin, [setRole(owner, ws, "member"), setRole(owner, ws, null), setRole(member, ws, "owner")]))).toEqual([
      "rejected:forbidden",
      "rejected:forbidden",
      "rejected:forbidden",
    ]);
    expect(statuses(await upload(owner, [setRole(owner, ws, null)]))).toEqual(["rejected:last_owner"]);
    expect(await memberOf(ws, owner)).toMatchObject({ role: "owner", removed: false });
  });

  it("answers 'not found' for pages and people the writer can't see, whatever the operation says", async () => {
    const ws = await workspace();
    const elsewhere = await workspace();
    const me = await person(ws);
    const guest = await person(ws, "guest");
    const owner = await person(ws, "owner");
    const stranger = await person(elsewhere);
    const privatePage = await seed(ws, id("p"), { owner, createdBy: owner });
    const farPage = await seed(elsewhere, id("p"));
    const results = await each(me, [
      share(guest, privatePage, "view"),
      { op: "PUT", table: "page_share", id: `${guest}:${privatePage}`, data: { level: "owner" } },
      share(guest, farPage, "view"),
      share(guest, "no_such_page", "view"),
      setRole(stranger, elsewhere, null),
      setRole(stranger, ws, "member"),
      { op: "PATCH", table: "workspace_member", id: "nobody", data: { role: "member" } },
      { op: "DELETE", table: "page_share", id: `:${farPage}` },
    ]);
    expect(statuses(results)).toEqual(Array(8).fill("rejected:not_found"));
    expect(await shares(privatePage)).toEqual([]);
    expect(await memberOf(elsewhere, stranger)).toMatchObject({ removed: false });
  });

  it("refuses a removed member's and a stranger's queued shares and removals", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const removed = await person(ws, "admin", true);
    const stranger = await person(null);
    const guest = await person(ws, "guest");
    const page = await seed(ws, id("p"));
    for (const actor of [removed, stranger]) {
      expect(statuses(await each(actor, [share(guest, page, "edit"), setRole(guest, ws, null), setRole(owner, ws, "member")]))).toEqual(Array(3).fill("rejected:not_found"));
    }
    expect(await shares(page)).toEqual([]);
    expect(await memberOf(ws, guest)).toMatchObject({ removed: false });
  });

  it("refuses shares the rules don't allow, and malformed share and membership rows", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const guest = await person(ws, "guest");
    const outsider = await person(null);
    const mine = await seed(ws, id("p"), { owner: me, createdBy: me });
    const page = await seed(ws, id("p"));
    const results = await each(me, [
      share(guest, mine, "view"),
      share(outsider, page, "view"),
      { op: "PUT", table: "page_share", id: `${guest}:${page}`, data: { level: "admin" } },
      { op: "PUT", table: "page_share", id: `${guest}:${page}`, data: { level: "view", user_id: outsider } },
      { op: "PUT", table: "page_share", id: `${guest}:${page}`, data: { level: "view", created_at: "now" } },
      { op: "PUT", table: "workspace_member", id: `${outsider}:${ws}`, data: { role: "member" } },
      { op: "PATCH", table: "workspace_member", id: `${guest}:${ws}`, data: { removed_at: null } },
      { op: "PATCH", table: "page", id: page, data: { title: "x" }, keepLinks: [] },
    ]);
    expect(statuses(results)).toEqual([
      "rejected:invalid",
      "rejected:invalid",
      "rejected:invalid",
      "rejected:invalid",
      "rejected:invalid",
      "rejected:not_found",
      "rejected:invalid",
      "rejected:invalid",
    ]);
    expect(await shares(page)).toEqual([]);
  });

  it("refuses keeping links when leaving, when changing a member to admin, or links that aren't the person's", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const admin = await person(ws, "admin");
    const member = await person(ws);
    const other = await person(ws);
    const page = await seed(ws, id("p"));
    const [own, others] = [await link(ws, page, member), await link(ws, page, other)];
    const results = await each(admin, [setRole(admin, ws, null, [await link(ws, page, admin)]), setRole(member, ws, "admin", [own]), setRole(member, ws, null, [others])]);
    expect(statuses(results)).toEqual(["rejected:forbidden", "rejected:forbidden", "rejected:invalid"]);
    expect(statuses(await upload(member, [setRole(member, ws, null, [own])]))).toEqual(["rejected:forbidden"]);
    expect(await linkOf(own)).toEqual({ created_by: member, revoked: false });
    expect(await memberOf(ws, member)).toMatchObject({ removed: false });
    expect(owner).toBeTruthy();
  });

  it("refuses a retry that changes which links are kept, as a different operation", async () => {
    const ws = await workspace();
    const admin = await person(ws, "admin");
    const member = await person(ws);
    const page = await seed(ws, id("p"));
    const [a, b] = [await link(ws, page, member), await link(ws, page, member)];
    expect(statuses(await upload(admin, [{ ...setRole(member, ws, null, [a]), opId: "keep" }]))).toEqual(["applied"]);
    expect(await upload(admin, [{ ...setRole(member, ws, null, [a, b]), opId: "keep" }])).toEqual([{ opId: "keep", status: "rejected:payload_mismatch" }]);
    expect(await linkOf(b)).toMatchObject({ revoked: true });
  });
});

describe("edge cases", () => {
  it("applies an unshare of nothing and a role set to what it is, telling apps/sync nothing", async () => {
    const ws = await workspace();
    const admin = await person(ws, "admin");
    const member = await person(ws);
    const page = await seed(ws, id("p"));
    const notices = await heard(async () => {
      expect(statuses(await upload(admin, [share(member, page, null), setRole(member, ws, "member")]))).toEqual(["applied", "applied"]);
    });
    expect(notices).toEqual([]);
  });

  it("applies a share, a move under it, a role change and a removal in one upload, in order", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const guest = await person(ws, "guest");
    const g2 = await person(ws, "guest");
    const [a, b] = [await seed(ws, id("p")), await seed(ws, id("p"))];
    const results = await upload(owner, [
      share(guest, a, "view"),
      share(g2, a, "edit"),
      { op: "PATCH", table: "page", id: b, data: { parent_id: a } },
      { op: "PATCH", table: "page_share", id: `${guest}:${a}`, data: { level: "edit" } },
      setRole(g2, ws, null),
    ]);
    expect(statuses(results)).toEqual(Array(5).fill("applied"));
    const rows = await expectOracle(ws);
    expect(rows.map((r) => [r.userId, r.pageId, r.level])).toEqual(sortRows(rows).map((r) => [guest, r.pageId, "edit"]));
    expect(rows).toHaveLength(2);
  });

  it("refuses a share that would show a guest more than the most pages, and leaves no rows", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const guest = await person(ws, "guest");
    const top = await seed(ws, id("p"));
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key) SELECT $1 || '_' || i, $2, $1, 'a' FROM generate_series(1, $3) AS i", [top, ws, MAX_PAGES_PER_GUEST]);
    const [result] = await upload(me, [share(guest, top, "view")]);
    expect(result!.status).toBe("rejected:too_large");
    expect(await shares(top)).toEqual([]);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.guest_page WHERE user_id = $1", [guest])).rows[0].n).toBe(0);
  }, 60_000);

  it("takes ids whose page part holds colons, and refuses ids with nothing on one side", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const guest = await person(ws, "guest");
    const page = await seed(ws, "p:with:colons");
    expect(statuses(await each(me, [share(guest, page, "view"), { op: "DELETE", table: "page_share", id: `${guest}:` }, { op: "DELETE", table: "workspace_member", id: `${guest}:` }]))).toEqual([
      "applied",
      "rejected:not_found",
      "rejected:not_found",
    ]);
    expect(await shares(page)).toEqual([{ id: `${guest}:${page}`, user_id: guest, level: "view" }]);
  });

  it("skips later operations on a share after one is refused, and deletes a shared page's share with it", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const guest = await person(ws, "guest");
    const page = await seed(ws, id("p"));
    const results = await upload(owner, [
      { op: "PUT", table: "page_share", id: `${guest}:${page}`, data: { level: "bad" } },
      share(guest, page, "view"),
    ]);
    expect(statuses(results)).toEqual(["rejected:invalid", "skipped:dependency"]);
    await upload(owner, [share(guest, page, "view"), { op: "PATCH", table: "page", id: page, data: { trashed_at: "2026-12-10T00:00:00Z" } }]);
    expect(await shares(page)).toHaveLength(1);
    const me = { userId: owner, workspaceId: ws };
    await deleteForGood(pool, me, page, (await lookAtPage(pool, me, page)).mark);
    expect(await shares(page)).toEqual([]);
    expect(await expectOracle(ws)).toEqual([]);
  });
});
