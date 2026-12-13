import type { Role } from "@workspace/access";
import { testDatabase } from "@workspace/db/testing";
import { afterAll, describe, expect, it } from "vitest";
import { applyUpload, type Result } from "./apply.ts";
import { MAX_FAVORITES } from "./favorites.ts";
import { parseUpload } from "./parse.ts";

/** Starring pages through the upload endpoint (docs/design/m1b-workspace.md, "Favorites"; M1b PR 1). Each test makes its own workspace. */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const NOW = Date.UTC(2026, 11, 12, 12);

async function person(ws: string, role: Role = "member"): Promise<string> {
  const user = id("u");
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [ws, user, role]);
  return user;
}
type RawOp = { op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data?: Record<string, unknown> };
let opCount = 0;
async function upload(actor: string, ...ops: RawOp[]): Promise<Result[]> {
  const body = { installId: "i1", ops: ops.map((o) => ({ ...o, metadata: JSON.stringify({ opId: `op_${++opCount}`, createdAt: NOW - 1000 }) })) };
  return (await applyUpload(pool, actor, parseUpload(body), { now: NOW })).results;
}
const statuses = async (actor: string, ...ops: RawOp[]) => (await upload(actor, ...ops)).map((r) => r.status);
const applied = async (actor: string, ...ops: RawOp[]) => expect(await statuses(actor, ...ops)).toEqual(ops.map(() => "applied"));

const newPage = (page: string, ws: string, extra: Record<string, unknown> = {}): RawOp => ({ op: "PUT", table: "page", id: page, data: { workspace_id: ws, parent_id: null, sort_key: "a", title: page, kind: "page", scope: "workspace", ...extra } });
const share = (user: string, page: string): RawOp => ({ op: "PUT", table: "page_share", id: `${user}:${page}`, data: { level: "view" } });
const star = (user: string, page: string, ws: string, key = "a0000"): RawOp => ({ op: "PUT", table: "favorite", id: `${user}:${page}`, data: { workspace_id: ws, page_id: page, sort_key: key } });
const unstar = (user: string, page: string): RawOp => ({ op: "DELETE", table: "favorite", id: `${user}:${page}` });
const move = (user: string, page: string, key: unknown): RawOp => ({ op: "PATCH", table: "favorite", id: `${user}:${page}`, data: { sort_key: key } });
const starred = async (user: string) => (await pool.query<{ page_id: string; sort_key: string }>("SELECT page_id, sort_key FROM app.favorite WHERE user_id = $1 ORDER BY sort_key, page_id", [user])).rows.map((r) => `${r.sort_key} ${r.page_id}`);

async function setup() {
  const ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  const [ann, ben, gus] = [await person(ws, "owner"), await person(ws), await person(ws, "guest")];
  const [one, two] = [id("p"), id("p")];
  await applied(ann, newPage(one, ws), newPage(two, ws));
  return { ws, ann, ben, gus, one, two };
}

describe("positive", () => {
  it("stars pages, moves one and takes one off, for their person alone", async () => {
    const { ws, ann, ben, one, two } = await setup();
    await applied(ben, star(ben, one, ws, "a0000"), star(ben, two, ws, "a0001"));
    await applied(ann, star(ann, one, ws));
    await applied(ben, move(ben, two, "Z"));
    expect(await starred(ben)).toEqual([`Z ${two}`, `a0000 ${one}`]);
    await applied(ben, unstar(ben, two));
    expect(await starred(ben)).toEqual([`a0000 ${one}`]);
    expect(await starred(ann)).toEqual([`a0000 ${one}`]);
  });

  it("stars a page made in the same upload, a Private one, a database and its row", async () => {
    const { ws, ben } = await setup();
    const [page, mine, database, row] = [id("p"), id("p"), id("p"), id("p")];
    await applied(
      ben,
      newPage(page, ws),
      star(ben, page, ws),
      newPage(mine, ws, { scope: "private" }),
      star(ben, mine, ws),
      newPage(database, ws, { kind: "database" }),
      newPage(row, ws, { kind: "row", parent_id: database }),
      star(ben, row, ws),
      star(ben, database, ws),
    );
    expect(await starred(ben)).toHaveLength(4);
  });

  it("lets a guest star a page under a shared one, a shared database's row, and a page of their own, and keeps them through the trash", async () => {
    const { ws, ann, gus, one } = await setup();
    const [under, database, row, own] = [id("p"), id("p"), id("p"), id("p")];
    await applied(ann, newPage(under, ws, { parent_id: one }), newPage(database, ws, { kind: "database" }), newPage(row, ws, { kind: "row", parent_id: database }));
    await applied(ann, { op: "PUT", table: "page_share", id: `${gus}:${one}`, data: { level: "edit" } }, share(gus, database));
    await applied(gus, newPage(own, ws, { parent_id: one }));
    const all = [under, database, row, own];
    await applied(gus, ...all.map((p) => star(gus, p, ws)));
    for (const trashed_at of ["2026-12-12T00:00:00Z", null]) {
      await applied(ann, ...[one, database].map((p): RawOp => ({ op: "PATCH", table: "page", id: p, data: { trashed_at } })));
      expect(await starred(gus)).toHaveLength(4);
    }
  });

  it("lets a guest star a page shared with them, and takes the star when the share goes", async () => {
    const { ws, ann, gus, one, two } = await setup();
    await applied(ann, share(gus, one), share(gus, two));
    await applied(gus, star(gus, one, ws), star(gus, two, ws, "a0001"));
    await applied(ann, { op: "DELETE", table: "page_share", id: `${gus}:${one}` });
    expect(await starred(gus)).toEqual([`a0001 ${two}`]);
  });
});

describe("negative", () => {
  it("refuses a page the person can't see exactly as one that doesn't exist", async () => {
    const { ws, ann, ben, gus, one } = await setup();
    const hidden = id("p");
    await applied(ann, newPage(hidden, ws, { scope: "private" }));
    const reasons = async (actor: string, page: string) => (await upload(actor, star(actor, page, ws))).map((r) => [r.status, r.reason?.replace(page, "PAGE")]);
    const missing = await reasons(ben, id("p"));
    expect(missing).toEqual([["rejected:not_found", "page PAGE not found"]]);
    expect(await reasons(ben, hidden)).toEqual(missing);
    expect(await reasons(gus, one)).toEqual(missing);
    const outsider = await person((await setup()).ws);
    expect(await reasons(outsider, one)).toEqual(missing);
    for (const who of [ben, gus, outsider]) expect(await starred(who)).toEqual([]);
  });

  it("refuses to star, move or unstar for someone else", async () => {
    const { ws, ann, ben, one } = await setup();
    await applied(ann, star(ann, one, ws));
    for (const op of [star(ann, one, ws, "Z"), move(ann, one, "Z"), unstar(ann, one)]) expect(await statuses(ben, op)).toEqual(["rejected:forbidden"]);
    expect(await statuses(ben, { ...star(ben, one, ws), id: `${ben}:` })).toEqual(["rejected:forbidden"]);
    expect(await starred(ann)).toEqual([`a0000 ${one}`]);
  });

  it("refuses a bad sort key, an unknown column, and ids that don't match the page", async () => {
    const { ws, ben, one, two } = await setup();
    const bad = async (data: Record<string, unknown>) => expect(await statuses(ben, { op: "PUT", table: "favorite", id: `${ben}:${one}`, data }), JSON.stringify(data)).toEqual(["rejected:invalid"]);
    await bad({ workspace_id: ws, page_id: one });
    for (const key of ["", "a b", "é", 1, null, "a".repeat(201)]) await bad({ workspace_id: ws, page_id: one, sort_key: key });
    await bad({ workspace_id: "elsewhere", page_id: one, sort_key: "a" });
    await bad({ workspace_id: ws, page_id: two, sort_key: "a" });
    await bad({ user_id: "other", sort_key: "a" });
    await bad({ created_at: "2026-01-01", sort_key: "a" });
    expect(await starred(ben)).toEqual([]);
    await applied(ben, star(ben, one, ws));
    expect(await statuses(ben, move(ben, one, "not ok"))).toEqual(["rejected:invalid"]);
    expect(await statuses(ben, { op: "PATCH", table: "favorite", id: `${ben}:${one}`, data: { page_id: two } })).toEqual(["rejected:invalid"]);
    expect(await starred(ben)).toEqual([`a0000 ${one}`]);
  });

  it("takes 100 in a workspace and refuses one more, until one goes", async () => {
    const { ws, ben, one, two } = await setup();
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key) SELECT $1 || ':' || g, $1, 'a' FROM generate_series(1, $2) g", [ws, MAX_FAVORITES]);
    await pool.query("INSERT INTO app.favorite (id, user_id, workspace_id, page_id, sort_key) SELECT $1 || ':' || id, $1, $2, id, 'a0000' FROM app.page WHERE workspace_id = $2 AND id LIKE $2 || ':%' LIMIT $3", [ben, ws, MAX_FAVORITES - 1]);
    expect(await upload(ben, star(ben, one, ws), star(ben, two, ws))).toMatchObject([{ status: "applied" }, { status: "rejected:too_large", reason: "a workspace has at most 100 favorites" }]);
    // At the limit, one already starred can still be starred again, as another device may.
    await applied(ben, star(ben, one, ws, "Z"));
    await applied(ben, unstar(ben, one), star(ben, two, ws));
    expect(await starred(ben)).toHaveLength(MAX_FAVORITES);
    // Each workspace has its own hundred, and so has each person.
    const other = await setup();
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [other.ws, ben]);
    await applied(ben, star(ben, other.one, other.ws));
    const cat = await person(ws);
    await applied(cat, star(cat, one, ws));
  });
});

describe("edge cases", () => {
  it("leaves one star for a page starred on two devices, and answers a repeated upload without starring again", async () => {
    const { ws, ben, one } = await setup();
    await applied(ben, star(ben, one, ws, "a0000"));
    await applied(ben, star(ben, one, ws, "a0005"));
    expect(await starred(ben)).toEqual([`a0005 ${one}`]);
    const body = { installId: "again", ops: [{ ...unstar(ben, one), metadata: JSON.stringify({ opId: "same", createdAt: NOW }) }] };
    const send = async () => (await applyUpload(pool, ben, parseUpload(body), { now: NOW })).results[0]!.status;
    expect(await send()).toBe("applied");
    await applied(ben, star(ben, one, ws));
    expect(await send()).toBe("duplicate");
    expect(await starred(ben)).toHaveLength(1);
  });

  it("takes off a star, or moves one, that went with its page, without an error", async () => {
    const { ws, ann, ben, one } = await setup();
    await applied(ben, star(ben, one, ws));
    await applied(ann, { op: "DELETE", table: "workspace_member", id: `${ben}:${ws}` });
    expect(await starred(ben)).toEqual([]);
    await applied(ben, move(ben, one, "Z"), unstar(ben, one));
    await applied(ben, { op: "PATCH", table: "favorite", id: `${ben}:${one}`, data: {} });
    expect(await starred(ben)).toEqual([]);
  });

  it("keeps a trashed page's star, and takes stars off a page moved to Private from everyone else in one upload", async () => {
    const { ws, ben, ann, one } = await setup();
    const own = id("p");
    await applied(ben, newPage(own, ws), star(ben, own, ws));
    await applied(ann, star(ann, own, ws), star(ann, one, ws));
    await applied(ann, { op: "PATCH", table: "page", id: one, data: { trashed_at: "2026-12-12T00:00:00Z" } });
    await applied(ben, { op: "PATCH", table: "page", id: own, data: { scope: "private" } });
    expect(await starred(ann)).toEqual([`a0000 ${one}`]);
    expect(await starred(ben)).toEqual([`a0000 ${own}`]);
  });

  it("doesn't star a page whose own creation was refused, and carries on", async () => {
    const { ws, ben, one } = await setup();
    const page = id("p");
    expect(await statuses(ben, newPage(page, ws, { kind: "nonsense" }), star(ben, page, ws), star(ben, one, ws))).toEqual(["rejected:invalid", "rejected:not_found", "applied"]);
  });

  it("moves a whole list on two devices at once, in opposite orders, without either failing", async () => {
    const { ws, ben } = await setup();
    const pages = Array.from({ length: 40 }, () => id("p"));
    await pool.query("INSERT INTO app.page (id, workspace_id, sort_key) SELECT unnest($1::text[]), $2, 'a'", [pages, ws]);
    await applied(ben, ...pages.map((p) => star(ben, p, ws)));
    for (let round = 0; round < 5; round++) {
      const [there, back] = await Promise.all([statuses(ben, ...pages.map((p) => move(ben, p, `b${round}`))), statuses(ben, ...pages.toReversed().map((p) => move(ben, p, `c${round}`)))]);
      expect(new Set([...there, ...back])).toEqual(new Set(["applied"]));
    }
  });

  it("can't cross a removal: a star sent while its person is being removed waits, and is refused", async () => {
    const { ws, ben, one } = await setup();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('fw_access:' || $1, 0))", [ws]);
      await client.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [ben]);
      const sent = statuses(ben, star(ben, one, ws));
      await expect.poll(async () => (await pool.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())")).rows[0].n).toBe(1);
      await client.query("COMMIT");
      expect(await sent).toEqual(["rejected:not_found"]);
    } finally {
      client.release();
    }
    expect(await starred(ben)).toEqual([]);
  });
});
