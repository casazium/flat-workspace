import { column, PowerSyncDatabase, Schema, Table, type AbstractPowerSyncDatabase } from "@powersync/node";
import { databaseUrl, migrate, newPool } from "@workspace/db";
import { DEV_POWERSYNC_SECRET, issueToken, POWERSYNC_AUDIENCE } from "@workspace/tokens";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyUpload } from "./upload/apply.ts";
import { parseUpload } from "./upload/parse.ts";

/**
 * The comment streams (powersync/sync-config.yaml; M5 PR 1) against the real PowerSync service: members get their
 * workspace's threads and comments, an owner those on their Private pages, and a guest those on the pages shared with
 * them at any level, from copies the server keeps per guest, in the same tables. Losing a share takes them away, and a
 * page moved into Private takes its comments from everyone else. Every check that a row is absent first waits for one
 * the same person should have.
 */

const SERVICE = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8090";
const WAIT_MS = 20_000;
const pool = newPool(databaseUrl(), 4);
const run = randomBytes(4).toString("hex");
const id = (name: string) => `${name}_${run}`;

const schema = new Schema({
  page: new Table({ workspace_id: column.text, scope: column.text, title: column.text }),
  guest_page: new Table({ page_id: column.text, level: column.text }),
  comment_thread: new Table({ page_id: column.text, workspace_id: column.text, block_id: column.text, anchor_start: column.text, anchor_end: column.text, quote: column.text, resolved_at: column.text, created_by: column.text }),
  comment: new Table({ thread_id: column.text, page_id: column.text, workspace_id: column.text, author_id: column.text, body: column.text, edited_at: column.text }),
});

const clients: Array<{ db: PowerSyncDatabase; dir: string }> = [];
async function device(userId: string): Promise<AbstractPowerSyncDatabase> {
  const dir = mkdtempSync(join(tmpdir(), "fw-powersync-comments-"));
  const db = new PowerSyncDatabase({ schema, database: { dbFilename: `${randomUUID()}.db`, dbLocation: dir, implementation: { type: "node:sqlite" } } });
  clients.push({ db, dir });
  await db.init();
  await db.connect(
    { fetchCredentials: async () => ({ endpoint: SERVICE, token: issueToken({ sub: userId, name: userId }, { secret: DEV_POWERSYNC_SECRET, audience: POWERSYNC_AUDIENCE }) }), uploadData: async () => {} },
    { retryDelayMs: 200 },
  );
  return db;
}
async function until<T>(db: AbstractPowerSyncDatabase, sql: string, ready: (rows: T[]) => boolean, params: unknown[] = []): Promise<T[]> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const rows = await db.getAll<T>(sql, params);
    if (ready(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`timed out waiting on ${sql}: last saw ${JSON.stringify(rows)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const ids = async (db: AbstractPowerSyncDatabase, table: string) => (await db.getAll<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`)).map((r) => r.id);
const has = (want: string) => (rows: Array<{ id: string }>) => rows.some((r) => r.id === want);
const lacks = (gone: string) => (rows: Array<{ id: string }>) => !rows.some((r) => r.id === gone);

async function account(name: string): Promise<string> {
  const user = id(name);
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  return user;
}
let opCount = 0;
async function upload(actor: string, ops: Array<{ op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data?: Record<string, unknown> }>): Promise<string[]> {
  const parsed = parseUpload({
    installId: `psc_${run}`,
    ops: ops.map((o) => ({ op: o.op, table: o.table, id: o.id, ...(o.data === undefined ? {} : { data: o.data }), metadata: JSON.stringify({ opId: `psc_${run}_${++opCount}`, createdAt: Date.now() }) })),
  });
  return (await applyUpload(pool, actor, parsed)).results.map((r) => r.status);
}
const text = (t: string) => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: t }] }] });
const page = (ws: string, p: string, scope = "workspace") => ({ op: "PUT" as const, table: "page", id: p, data: { workspace_id: ws, sort_key: "a", title: p, kind: "page", scope } });
const thread = (t: string, p: string) => ({ op: "PUT" as const, table: "comment_thread", id: t, data: { page_id: p, block_id: "b_1", anchor_start: null, anchor_end: null, quote: "q" } });
const comment = (c: string, t: string, body = "hello") => ({ op: "PUT" as const, table: "comment", id: c, data: { thread_id: t, body: text(body) } });
const share = (user: string, p: string, level: string) => ({ op: "PUT" as const, table: "page_share", id: `${user}:${p}`, data: { level } });

// One workspace: an owner, a member, and two guests. SHARED is shared with the commenter (comment) and the viewer
// (view); OPEN isn't shared; the member has a Private page. Each page has a thread with a comment.
const W = id("w");
const [SHARED, OPEN, MINE] = [id("shared"), id("open"), id("mine")];
const [T_SHARED, T_OPEN, T_MINE] = [id("ts"), id("to"), id("tm")];
const [C_SHARED, C_OPEN, C_MINE] = [id("cs"), id("co"), id("cm")];
let owner: string, member: string, commenter: string, viewer: string;

beforeAll(async () => {
  const live = await fetch(`${SERVICE}/probes/liveness`).then(
    (r) => r.ok,
    () => false,
  );
  if (!live) throw new Error(`PowerSync isn't reachable at ${SERVICE}: migrate, then start powersync-app (CLAUDE.md, "Commands")`);
  await migrate(pool);
  [owner, member, commenter, viewer] = [await account("ola"), await account("max"), await account("cat"), await account("vic")];
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Comments')", [W]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'guest'), ($1, $5, 'guest')", [W, owner, member, commenter, viewer]);
  expect(await upload(owner, [page(W, SHARED), page(W, OPEN), share(commenter, SHARED, "comment"), share(viewer, SHARED, "view"), thread(T_SHARED, SHARED), comment(C_SHARED, T_SHARED), thread(T_OPEN, OPEN), comment(C_OPEN, T_OPEN)])).toEqual(
    Array(8).fill("applied"),
  );
  expect(await upload(member, [page(W, MINE, "private"), thread(T_MINE, MINE), comment(C_MINE, T_MINE)])).toEqual(Array(3).fill("applied"));
}, 60_000);

afterAll(async () => {
  for (const { db, dir } of clients) {
    await db.disconnectAndClear().catch(() => {});
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
  await pool.end();
});

describe("positive", () => {
  it("syncs a workspace's threads and comments to its members, and an owner's Private ones to them alone", async () => {
    const [ownerDb, memberDb] = [await device(owner), await device(member)];
    await until(memberDb, "SELECT id FROM comment", has(C_MINE));
    await until(memberDb, "SELECT id FROM comment", has(C_OPEN));
    expect(await ids(memberDb, "comment_thread")).toEqual([T_MINE, T_OPEN, T_SHARED].sort());
    await until(ownerDb, "SELECT id FROM comment", (rows: Array<{ id: string }>) => has(C_SHARED)(rows) && has(C_OPEN)(rows));
    expect(await ids(ownerDb, "comment")).toEqual([C_OPEN, C_SHARED].sort());
    const [row] = await memberDb.getAll<{ author_id: string; body: string; page_id: string }>("SELECT author_id, body, page_id FROM comment WHERE id = ?", [C_OPEN]);
    expect({ ...row, body: JSON.parse(row!.body) }).toEqual({ author_id: owner, body: JSON.parse(text("hello")), page_id: OPEN });
  }, 60_000);

  it("syncs a shared page's threads to its guests at view and comment, from their copies, and a reply as it is written", async () => {
    const [commenterDb, viewerDb] = [await device(commenter), await device(viewer)];
    await until(viewerDb, "SELECT id FROM comment", has(C_SHARED));
    const [t] = await viewerDb.getAll<{ page_id: string; quote: string; created_by: string }>("SELECT page_id, quote, created_by FROM comment_thread WHERE id = ?", [T_SHARED]);
    expect(t).toEqual({ page_id: SHARED, quote: "q", created_by: owner });
    const reply = id("reply");
    expect(await upload(commenter, [comment(reply, T_SHARED, "from a guest")])).toEqual(["applied"]);
    await until(viewerDb, "SELECT id FROM comment", has(reply));
    await until(commenterDb, "SELECT id FROM comment", has(reply));
    expect(await ids(viewerDb, "comment_thread")).toEqual([T_SHARED]);
    expect(await ids(commenterDb, "comment")).toEqual([C_SHARED, reply].sort());
  }, 60_000);
});

describe("negative", () => {
  it("never syncs comments on pages a guest can't see, or another member's Private page", async () => {
    const [viewerDb, ownerDb] = [await device(viewer), await device(owner)];
    await until(viewerDb, "SELECT id FROM comment", has(C_SHARED));
    expect(await ids(viewerDb, "comment")).not.toContain(C_OPEN);
    await until(ownerDb, "SELECT id FROM comment", has(C_OPEN));
    expect(await ids(ownerDb, "comment")).not.toContain(C_MINE);
    expect(await ids(ownerDb, "comment_thread")).not.toContain(T_MINE);
  }, 60_000);

  it("takes a page's comments from a guest whose share is removed", async () => {
    const [p, t, c] = [id("p_rev"), id("t_rev"), id("c_rev")];
    expect(await upload(owner, [page(W, p), share(viewer, p, "view"), thread(t, p), comment(c, t)])).toEqual(Array(4).fill("applied"));
    const viewerDb = await device(viewer);
    await until(viewerDb, "SELECT id FROM comment", has(c));
    expect(await upload(owner, [{ op: "DELETE", table: "page_share", id: `${viewer}:${p}` }])).toEqual(["applied"]);
    await until(viewerDb, "SELECT id FROM comment", lacks(c));
    await until(viewerDb, "SELECT id FROM comment_thread", lacks(t));
    expect(await ids(viewerDb, "comment")).toContain(C_SHARED);
  }, 60_000);
});

describe("edge cases", () => {
  it("takes a page's comments from everyone else when it moves into Private, and back when it moves out", async () => {
    const [p, t, c] = [id("p_move"), id("t_move"), id("c_move")];
    expect(await upload(member, [page(W, p), thread(t, p), comment(c, t)])).toEqual(Array(3).fill("applied"));
    const ownerDb = await device(owner);
    await until(ownerDb, "SELECT id FROM comment", has(c));
    expect(await upload(member, [{ op: "PATCH", table: "page", id: p, data: { scope: "private" } }])).toEqual(["applied"]);
    await until(ownerDb, "SELECT id FROM comment", lacks(c));
    const memberDb = await device(member);
    await until(memberDb, "SELECT id FROM comment", has(c));
    expect(await upload(member, [{ op: "PATCH", table: "page", id: p, data: { scope: "workspace" } }])).toEqual(["applied"]);
    await until(ownerDb, "SELECT id FROM comment", has(c));
  }, 60_000);

  it("gives a guest shared later the page's earlier comments, and drops a deleted thread for everyone", async () => {
    const [p, t, c] = [id("p_late"), id("t_late"), id("c_late")];
    expect(await upload(owner, [page(W, p), thread(t, p), comment(c, t)])).toEqual(Array(3).fill("applied"));
    const commenterDb = await device(commenter);
    await until(commenterDb, "SELECT id FROM comment", has(C_SHARED));
    expect(await ids(commenterDb, "comment")).not.toContain(c);
    expect(await upload(owner, [share(commenter, p, "comment")])).toEqual(["applied"]);
    await until(commenterDb, "SELECT id FROM comment", has(c));
    expect(await upload(owner, [{ op: "DELETE", table: "comment_thread", id: t }])).toEqual(["applied"]);
    await until(commenterDb, "SELECT id FROM comment_thread", lacks(t));
    await until(commenterDb, "SELECT id FROM comment", lacks(c));
  }, 60_000);
});
