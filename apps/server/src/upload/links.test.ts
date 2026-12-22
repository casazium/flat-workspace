import type { Role } from "@workspace/access";
import { ACCESS_CHANNEL } from "@workspace/db";
import { testDatabase } from "@workspace/db/testing";
import { createHash, randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { applyUpload, type Result } from "./apply.ts";
import { BadRequest, parseUpload } from "./parse.ts";

/**
 * Read-only links and the workspace's switch for them through the write endpoint, against Postgres (M2 PR 12a). A
 * device makes the token and uploads only its hash; links are revoked, never deleted; the switch is the workspace
 * row's `links_enabled`. Every rule a guest, a member, an admin or a stranger must not break is tried directly.
 */

const db = await testDatabase();
const pool = db.pool;
afterAll(() => db.drop());

let n = 0;
const id = (prefix: string) => `${prefix}_${++n}`;
const NOW = Date.UTC(2026, 11, 9, 12);
const token = () => randomBytes(32).toString("base64url");
const hashOf = (t: string) => createHash("sha256").update(t).digest("hex");

async function workspace(): Promise<string> {
  const ws = id("w");
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, $1)", [ws]);
  return ws;
}

async function person(ws: string | null, role: Role = "member"): Promise<string> {
  const user = id("u");
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  if (ws !== null) await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [ws, user, role]);
  return user;
}

async function page(ws: string, extra: { parent?: string; owner?: string; createdBy?: string; trashed?: boolean } = {}): Promise<string> {
  const pageId = id("p");
  await pool.query(
    `INSERT INTO app.page (id, workspace_id, parent_id, sort_key, created_by, scope, owner_id, trashed_at)
     VALUES ($1, $2, $3, 'a', $4, $5, $6, CASE WHEN $7 THEN now() END)`,
    [pageId, ws, extra.parent ?? null, extra.createdBy ?? extra.owner ?? null, extra.owner === undefined ? "workspace" : "private", extra.owner ?? null, extra.trashed ?? false],
  );
  return pageId;
}

type RawOp = { op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data?: Record<string, unknown>; keepLinks?: string[]; opId?: string };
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

/** A new link as the device writes it: its id, the page, and its token's hash. */
const make = (linkId: string, pageId: string, hash = hashOf(token()), extra: Record<string, unknown> = {}): RawOp => ({
  op: "PUT",
  table: "page_link",
  id: linkId,
  data: { page_id: pageId, token_hash: hash, ...extra },
});
const revoke = (linkId: string, at: string | null = new Date(NOW).toISOString()): RawOp => ({ op: "PATCH", table: "page_link", id: linkId, data: { revoked_at: at } });
const setLinks = (ws: string, value: unknown): RawOp => ({ op: "PATCH", table: "workspace", id: ws, data: { links_enabled: value } });

type Stored = { page_id: string; workspace_id: string; created_by: string; revoked: boolean; token_hash: string | null };
const linkOf = async (linkId: string): Promise<Stored | undefined> =>
  (
    await pool.query<Stored>(
      `SELECT l.page_id, l.workspace_id, l.created_by, l.revoked_at IS NOT NULL AS revoked, t.token_hash
       FROM app.page_link l LEFT JOIN app.page_link_token t ON t.link_id = l.id WHERE l.id = $1`,
      [linkId],
    )
  ).rows[0];
const enabled = async (ws: string) => (await pool.query<{ links_enabled: boolean }>("SELECT links_enabled FROM app.workspace WHERE id = $1", [ws])).rows[0]!.links_enabled;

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
  it("lets a member link a page, storing who made it and the token's hash, never the token", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const p = await page(ws);
    const t = token();
    const L = id("l");
    // The device restates what it wrote: the workspace, itself as maker, a local time and no revocation.
    expect(statuses(await upload(me, [make(L, p, hashOf(t), { workspace_id: ws, created_by: me, created_at: "2026-12-09T11:00:00Z", revoked_at: null })]))).toEqual(["applied"]);
    expect(await linkOf(L)).toEqual({ page_id: p, workspace_id: ws, created_by: me, revoked: false, token_hash: hashOf(t) });
    const stored = JSON.stringify((await pool.query("SELECT * FROM app.page_link l JOIN app.page_link_token t ON t.link_id = l.id WHERE l.id = $1", [L])).rows);
    expect(stored).not.toContain(t);
    // The server's clock, not the device's, says when it was made.
    const made = (await pool.query<{ created_at: Date }>("SELECT created_at FROM app.page_link WHERE id = $1", [L])).rows[0]!.created_at;
    expect(made.toISOString()).not.toBe("2026-12-09T11:00:00.000Z");
  });

  it("lets the maker revoke their link, and tells apps/sync to check the page's open viewers", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const p = await page(ws);
    const L = id("l");
    await upload(me, [make(L, p)]);
    const notices = await heard(async () => expect(statuses(await upload(me, [revoke(L)]))).toEqual(["applied"]));
    expect(notices).toEqual([JSON.stringify({ p: [p] })]);
    expect((await linkOf(L))!.revoked).toBe(true);
  });

  it("lets owners and admins revoke anyone's link and switch links off and on, closing every viewer in the workspace", async () => {
    const ws = await workspace();
    const [owner, admin, member] = [await person(ws, "owner"), await person(ws, "admin"), await person(ws)];
    const p = await page(ws);
    const [L1, L2] = [id("l"), id("l")];
    await upload(member, [make(L1, p), make(L2, p)]);
    expect(statuses(await upload(admin, [revoke(L1)]))).toEqual(["applied"]);
    expect(statuses(await upload(owner, [revoke(L2)]))).toEqual(["applied"]);
    expect([(await linkOf(L1))!.revoked, (await linkOf(L2))!.revoked]).toEqual([true, true]);

    const off = await heard(async () => expect(statuses(await upload(admin, [setLinks(ws, 0)]))).toEqual(["applied"]));
    expect(off).toEqual([JSON.stringify({ w: ws })]);
    expect(await enabled(ws)).toBe(false);
    // Switching on opens nothing that was closed, so no viewer needs checking.
    const on = await heard(async () => expect(statuses(await upload(owner, [setLinks(ws, true)]))).toEqual(["applied"]));
    expect(on).toEqual([]);
    expect(await enabled(ws)).toBe(true);
  });

  it("revokes a removed member's links and tells apps/sync about the person and the pages", async () => {
    const ws = await workspace();
    const [owner, member] = [await person(ws, "owner"), await person(ws)];
    const [p1, p2] = [await page(ws), await page(ws)];
    const [L1, L2] = [id("l"), id("l")];
    await upload(member, [make(L1, p1), make(L2, p2)]);
    const notices = await heard(async () =>
      expect(statuses(await upload(owner, [{ op: "DELETE", table: "workspace_member", id: `${member}:${ws}`, keepLinks: [L2] }]))).toEqual(["applied"]),
    );
    expect(notices.map((x) => JSON.parse(x))).toEqual(expect.arrayContaining([{ u: [member] }, { p: [p1, p2] }]));
    expect(await linkOf(L1)).toMatchObject({ revoked: true, created_by: member });
    expect(await linkOf(L2)).toMatchObject({ revoked: false, created_by: owner });
  });

  it("drops a page's revoked links when it moves into its maker's Private section", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const p = await page(ws, { createdBy: me });
    const child = await page(ws, { parent: p, createdBy: me });
    const [L1, L2] = [id("l"), id("l")];
    await upload(me, [make(L1, p), make(L2, child), revoke(L1), revoke(L2)]);
    expect(statuses(await upload(me, [{ op: "PATCH", table: "page", id: p, data: { scope: "private" } }]))).toEqual(["applied"]);
    expect([await linkOf(L1), await linkOf(L2)]).toEqual([undefined, undefined]);
    expect((await pool.query("SELECT 1 FROM app.page_link_token WHERE link_id = ANY($1)", [[L1, L2]])).rowCount).toBe(0);
  });
});

describe("negative", () => {
  it("refuses links from guests, even on pages shared with them to edit, and their revokes", async () => {
    const ws = await workspace();
    const [member, guest] = [await person(ws), await person(ws, "guest")];
    const p = await page(ws);
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'edit')", [p, guest]);
    const L = id("l");
    expect(statuses(await upload(guest, [make(id("l"), p)]))).toEqual(["rejected:forbidden"]);
    await upload(member, [make(L, p)]);
    expect(statuses(await upload(guest, [revoke(L)]))).toEqual(["rejected:forbidden"]);
    expect(statuses(await upload(guest, [setLinks(ws, false)]))).toEqual(["rejected:forbidden"]);
    expect((await linkOf(L))!.revoked).toBe(false);
    // A link on a page not shared with the guest is unknown to them, however the operation is malformed.
    const unshared = await page(ws);
    const hidden = id("l");
    await upload(member, [make(hidden, unshared)]);
    for (const data of [{ page_id: "x" }, { revoked_at: "t" }, {}]) {
      expect(statuses(await upload(guest, [{ op: "PATCH", table: "page_link", id: hidden, data }]))).toEqual(["rejected:not_found"]);
    }
    expect(statuses(await upload(guest, [{ op: "DELETE", table: "page_link", id: hidden }]))).toEqual(["rejected:not_found"]);
  });

  it("answers not found for pages and links the writer can't see, whatever else the operation says", async () => {
    const ws = await workspace();
    const other = await workspace();
    const [me, them, stranger] = [await person(ws), await person(ws), await person(other)];
    const theirs = await page(ws, { owner: them });
    const elsewhere = await page(other);
    const L = id("l");
    await upload(stranger, [make(L, elsewhere)]);
    for (const op of [
      make(id("l"), theirs),
      make(id("l"), elsewhere),
      make(id("l"), "no_such_page"),
      make(id("l"), theirs, "not-a-hash", { colour: "red" }),
      revoke(L),
      { op: "PATCH", table: "page_link", id: L, data: { page_id: "x" } } as RawOp,
      { op: "DELETE", table: "page_link", id: L } as RawOp,
      revoke("no_such_link"),
      setLinks(other, false),
      setLinks(other, "nonsense"),
    ]) {
      expect(statuses(await upload(me, [op]))).toEqual(["rejected:not_found"]);
    }
    expect((await linkOf(L))!.revoked).toBe(false);
    expect(await enabled(other)).toBe(true);
  });

  it("refuses a link on a Private, trashed or switched-off page, and switching by a member", async () => {
    const ws = await workspace();
    const [owner, me] = [await person(ws, "owner"), await person(ws)];
    const mine = await page(ws, { owner: me });
    const trashed = await page(ws, { trashed: true });
    const p = await page(ws);
    expect(statuses(await upload(me, [make(id("l"), mine)]))).toEqual(["rejected:invalid"]);
    expect(statuses(await upload(me, [make(id("l"), trashed)]))).toEqual(["rejected:invalid"]);
    expect(statuses(await upload(me, [setLinks(ws, false)]))).toEqual(["rejected:forbidden"]);
    await upload(owner, [setLinks(ws, false)]);
    expect(statuses(await upload(me, [make(id("l"), p)]))).toEqual(["rejected:forbidden"]);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.page_link WHERE workspace_id = $1", [ws])).rows[0]!.n).toBe(0);
  });

  it("refuses malformed links: a bad or missing hash, a revoked start, another maker or workspace, unknown columns", async () => {
    const ws = await workspace();
    const other = await workspace();
    const me = await person(ws);
    const them = await person(ws);
    const p = await page(ws);
    for (const op of [
      make(id("l"), p, "A".repeat(64)),
      make(id("l"), p, "a".repeat(63)),
      make(id("l"), p, "a".repeat(65)),
      make(id("l"), p, "g".repeat(64)),
      { op: "PUT", table: "page_link", id: id("l"), data: { page_id: p } } as RawOp,
      make(id("l"), p, undefined, { revoked_at: new Date(NOW).toISOString() }),
      make(id("l"), p, undefined, { created_by: them }),
      make(id("l"), p, undefined, { workspace_id: other }),
      make(id("l"), p, undefined, { colour: "red" }),
    ]) {
      const [result] = await upload(me, [op]);
      expect(result!.status).toBe("rejected:invalid");
      expect(result!.reason).toBeTruthy();
    }
    expect((await pool.query("SELECT count(*)::int AS n FROM app.page_link WHERE workspace_id = $1", [ws])).rows[0]!.n).toBe(0);
  });

  it("never changes a link but by revoking it, never deletes one, and never brings one back", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const [p, q] = [await page(ws), await page(ws)];
    const L = id("l");
    const hash = hashOf(token());
    await upload(me, [make(L, p, hash)]);
    for (const data of [{ page_id: q }, { token_hash: hashOf(token()) }, { created_by: me }, {}, { revoked_at: 5 }, { revoked_at: "" }]) {
      expect(statuses(await upload(me, [{ op: "PATCH", table: "page_link", id: L, data }]))).toEqual(["rejected:invalid"]);
    }
    const [deleted] = await upload(me, [{ op: "DELETE", table: "page_link", id: L }]);
    expect(deleted).toMatchObject({ status: "rejected:invalid", reason: "a link is revoked, not deleted" });
    expect(await linkOf(L)).toEqual({ page_id: p, workspace_id: ws, created_by: me, revoked: false, token_hash: hash });
    await upload(me, [revoke(L)]);
    expect(statuses(await upload(me, [revoke(L, null)]))).toEqual(["rejected:invalid"]);
    expect((await linkOf(L))!.revoked).toBe(true);
  });

  it("refuses a link id or token in use anywhere, and keepLinks on anything but a membership", async () => {
    const ws = await workspace();
    const other = await workspace();
    const [me, them] = [await person(ws), await person(other)];
    const [p, q] = [await page(ws), await page(other)];
    const [L, M] = [id("l"), id("l")];
    const hash = hashOf(token());
    await upload(them, [make(M, q, hash)]);
    expect(statuses(await upload(me, [make(M, p)]))).toEqual(["rejected:invalid"]);
    expect(statuses(await upload(me, [make(L, p, hash)]))).toEqual(["rejected:invalid"]);
    await upload(me, [make(L, p)]);
    expect(statuses(await upload(me, [make(L, p)]))).toEqual(["rejected:invalid"]);
    // Two new links with one token in one upload: the first is made, the second refused.
    const twice = hashOf(token());
    expect(statuses(await upload(me, [make(id("l"), p, twice), make(id("l"), p, twice)]))).toEqual(["applied", "rejected:invalid"]);
    expect(statuses(await upload(me, [{ ...make(id("l"), p), keepLinks: [L] }]))).toEqual(["rejected:invalid"]);
    expect(statuses(await upload(me, [{ ...revoke(L), keepLinks: [L] }]))).toEqual(["rejected:invalid"]);
    expect((await linkOf(M))!.page_id).toBe(q);
  });

  it("refuses a workspace change other than the switch and the name, and switch values that aren't true or false", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    for (const op of [
      { op: "PUT", table: "workspace", id: ws, data: { name: "x", links_enabled: 1 } },
      { op: "DELETE", table: "workspace", id: ws },
      { op: "PATCH", table: "workspace", id: ws, data: { slack_team: "Theirs" } },
      { op: "PATCH", table: "workspace", id: ws, data: { created_by: owner, links_enabled: false } },
      { op: "PATCH", table: "workspace", id: ws, data: {} },
      setLinks(ws, 2),
      setLinks(ws, "false"),
      setLinks(ws, null),
      { ...setLinks(ws, false), keepLinks: [] },
    ] as RawOp[]) {
      expect(statuses(await upload(owner, [op]))).toEqual(["rejected:invalid"]);
    }
    expect(await enabled(ws)).toBe(true);
  });
});

describe("edge cases", () => {
  it("makes and revokes a link in one upload, storing it revoked with its hash", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const p = await page(ws);
    const L = id("l");
    const hash = hashOf(token());
    expect(statuses(await upload(me, [make(L, p, hash), revoke(L)]))).toEqual(["applied", "applied"]);
    expect(await linkOf(L)).toEqual({ page_id: p, workspace_id: ws, created_by: me, revoked: true, token_hash: hash });
  });

  it("never stores a link made, revoked and moved into Private in one upload, and a refused link leaves no hash", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const p = await page(ws, { createdBy: me });
    const [L, M] = [id("l"), id("l")];
    const hash = hashOf(token());
    const results = await upload(me, [make(L, p), revoke(L), { op: "PATCH", table: "page", id: p, data: { scope: "private" } }, make(M, p, hash)]);
    expect(statuses(results)).toEqual(["applied", "applied", "applied", "rejected:invalid"]);
    expect([await linkOf(L), await linkOf(M)]).toEqual([undefined, undefined]);
    // The refused link's token is free for a later link, in the same upload or another.
    const [q, trashed] = [await page(ws), await page(ws, { trashed: true })];
    expect(statuses(await upload(me, [make(id("l"), trashed, hash), make(id("l"), q, hash)]))).toEqual(["rejected:invalid", "applied"]);
    expect(statuses(await upload(me, [make(id("l"), q, hash)]))).toEqual(["rejected:invalid"]);
  });

  it("revokes a revoked link again without a change or a notice, and switches to the same value without either", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    const p = await page(ws);
    const L = id("l");
    await upload(owner, [make(L, p), revoke(L)]);
    const at = (await pool.query("SELECT revoked_at FROM app.page_link WHERE id = $1", [L])).rows[0]!.revoked_at;
    const notices = await heard(async () => {
      expect(statuses(await upload(owner, [revoke(L), setLinks(ws, true), setLinks(ws, 1)]))).toEqual(["applied", "applied", "applied"]);
      // Setting a live link's revoked_at to none changes nothing either.
      const live = id("l");
      await upload(owner, [make(live, p)]);
      expect(statuses(await upload(owner, [revoke(live, null)]))).toEqual(["applied"]);
      expect((await linkOf(live))!.revoked).toBe(false);
    });
    expect(notices).toEqual([]);
    expect((await pool.query("SELECT revoked_at FROM app.page_link WHERE id = $1", [L])).rows[0]!.revoked_at).toEqual(at);
  });

  it("ends where it started when switched off and on in one upload, writing and closing nothing", async () => {
    const ws = await workspace();
    const owner = await person(ws, "owner");
    // In memory the switch ends on, so nothing is written and nothing needs closing.
    const notices = await heard(async () => expect(statuses(await upload(owner, [setLinks(ws, false), setLinks(ws, true)]))).toEqual(["applied", "applied"]));
    expect(notices).toEqual([]);
    expect(await enabled(ws)).toBe(true);
  });

  it("takes link ids of up to 200 characters with colons, and refuses longer ones or spaces before anything is read", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const p = await page(ws);
    const long = `l:${"x".repeat(198)}`;
    expect(statuses(await upload(me, [make(long, p)]))).toEqual(["applied"]);
    expect((await linkOf(long))!.page_id).toBe(p);
    expect(() => parseUpload({ installId: "i1", ops: [raw(make(`${long}x`, p))] })).toThrow(BadRequest);
    expect(() => parseUpload({ installId: "i1", ops: [raw(make("l ü", p))] })).toThrow(BadRequest);
  });

  it("answers a retried link from the ledger, and refuses the same op id with another token", async () => {
    const ws = await workspace();
    const me = await person(ws);
    const p = await page(ws);
    const L = id("l");
    const op = { ...make(L, p), opId: id("op") };
    expect(statuses(await upload(me, [op]))).toEqual(["applied"]);
    expect(await upload(me, [op])).toEqual([{ opId: op.opId, status: "duplicate", originalStatus: "applied" }]);
    expect(statuses(await upload(me, [{ ...op, data: { ...op.data, token_hash: hashOf(token()) } }]))).toEqual(["rejected:payload_mismatch"]);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.page_link_token WHERE link_id = $1", [L])).rows[0]!.n).toBe(1);
  });

  it("lets a member revoke a link on a page they edit that someone else made, but an admin's switch outlives a member's revoke", async () => {
    const ws = await workspace();
    const [admin, a, b] = [await person(ws, "admin"), await person(ws), await person(ws)];
    const p = await page(ws);
    const L = id("l");
    await upload(a, [make(L, p)]);
    await upload(admin, [setLinks(ws, false)]);
    expect(statuses(await upload(b, [revoke(L)]))).toEqual(["applied"]);
    expect(await enabled(ws)).toBe(false);
    expect((await linkOf(L))!.revoked).toBe(true);
  });
});
