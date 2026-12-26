import { testDatabase } from "@workspace/db/testing";
import { READABLE_PAGES_SQL } from "@workspace/db/access";
import { encodeDoc, jsonToYDoc } from "@workspace/editor";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DiskFiles } from "../attachments/files.ts";
import { lookForFiles } from "../attachments/shown.ts";
import { createInvite } from "../invites.ts";
import { mirrorId } from "../upload/databases.ts";
import { buildArchive } from "./archive.ts";
import type { ExportScope } from "./jobs.ts";
import { DELETED_ACCOUNT, FORMER_MEMBER, SNAPSHOT_TABLES, takeSnapshot, type SnapshotOptions } from "./snapshot.ts";
import { SpoolReader } from "./spool.ts";
import { docOf, everything, paragraph, TestWorkspace, unzipped } from "./testing.ts";

/**
 * What an export may hold (docs/design/workspace-export.md, "What goes in"; decision 0120): every entry of the archive
 * is inflated and searched. Text that must not be there is seeded beside text that must, so a search that finds
 * nothing because the archive is empty, or unreadable, fails.
 */
vi.setConfig({ testTimeout: 30_000 });

const db = await testDatabase();
const pool = db.pool;
let root: string;
let files: DiskFiles;
let n = 0;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-export-snapshot-"));
  files = new DiskFiles(root);
});
afterAll(async () => {
  await db.drop();
  await rm(root, { recursive: true, force: true });
});

const options = (more: Partial<SnapshotOptions> = {}): SnapshotOptions => ({ scanned: false, has: (w, h) => files.has(w, h), room: async () => {}, ...more });
async function workdir(): Promise<string> {
  const dir = join(root, `work-${++n}`);
  await mkdir(dir);
  return dir;
}
async function archive(ws: TestWorkspace, userId: string, scope: ExportScope, more: Partial<SnapshotOptions> = {}, from: pg.Pool = pool) {
  const dir = await workdir();
  const index = await takeSnapshot(from, { workspaceId: ws.id, userId, scope }, dir, options(more));
  await buildArchive({ dir, out: join(dir, "x.zip"), files: root });
  const found = await unzipped(join(dir, "x.zip"));
  return { index, found, all: everything(found) };
}

/** A workspace with something of everybody's: what Ann may have says KEEP, and everything else says SECRET. */
async function seeded() {
  const ws = await TestWorkspace.create(pool, root, "Acme");
  const ann = await ws.person("Ann", "owner");
  const ben = await ws.person("Ben", "member");
  const home = await ws.page("KEEP home", { doc: docOf(paragraph("b1", "KEEP home text")) });
  const mine = await ws.page("KEEP mine", { owner: ann, doc: docOf(paragraph("b1", "KEEP mine text")) });
  const bens = await ws.page("SECRET bens", { owner: ben, doc: docOf(paragraph("b1", "SECRET bens text")) });
  const under = await ws.page("SECRET under", { owner: ben, parent: bens, doc: docOf(paragraph("b1", "SECRET under text")) });
  const trashed = await ws.page("SECRET trashed", { trashed: true, doc: docOf(paragraph("b1", "SECRET trashed text")) });
  await ws.thread(home, "b1", ben, "KEEP comment", [0, 4]);
  await ws.thread(bens, "b1", ben, "SECRET comment");
  await ws.thread(trashed, "b1", ann, "SECRET trashed comment");
  await ws.file(home, "KEEP-file.txt", "KEEP file bytes");
  await ws.file(bens, "SECRET-file.txt", "SECRET file bytes");
  await ws.file(trashed, "SECRET-trash.txt", "SECRET trashed bytes");
  return { ws, ann, ben, home, mine, bens, under, trashed };
}

describe("positive", () => {
  it("holds, for an owner, the workspace's pages and their own Private pages, and nothing of anyone else's or the trash", async () => {
    const { ws, ann } = await seeded();
    const { all, index } = await archive(ws, ann, "workspace");
    for (const kept of ["KEEP home", "KEEP home text", "KEEP mine text", "KEEP comment", "KEEP-file.txt", "KEEP file bytes", "Ben"]) expect(all).toContain(kept);
    expect(all).not.toContain("SECRET");
    expect(all).not.toContain("@example.test");
    expect(index.pages.length).toBe(2);
  });

  it("holds, for a member, only their own Private pages", async () => {
    const { ws, ben } = await seeded();
    const { all } = await archive(ws, ben, "private");
    for (const kept of ["SECRET bens text", "SECRET under text", "SECRET comment", "SECRET file bytes"]) expect(all).toContain(kept);
    for (const left of ["KEEP", "SECRET trashed"]) expect(all).not.toContain(left);
    expect(all).toContain("a member's export holds only their own Private pages");
  });

  it("reads only the tables and columns it says it does: run as a role that may read nothing else", async () => {
    const { ws, ann } = await seeded();
    // A database with each of what one has, so every query runs as the role.
    const table = await ws.page("KEEP table", { kind: "database" });
    await ws.property(table, { id: "pr_note", name: "KEEP note", type: "text" });
    await ws.property(table, { id: "pr_sum", name: "KEEP sum", type: "formula" }, "a1");
    await ws.property(table, { id: "pr_rel", name: "KEEP self", type: "relation", targetDatabaseId: table }, "a2");
    await pool.query("INSERT INTO app.formula_definition (id, database_id, workspace_id, scope, language_version, source) VALUES ('pr_sum', $1, $2, 'workspace', 1, '40+2')", [table, ws.id]);
    await pool.query("INSERT INTO app.database_view (id, database_id, workspace_id, scope, position, view) VALUES ('v_keep', $1, $2, 'workspace', 'a0', $3)", [table, ws.id, { id: "v_keep", name: "KEEP view", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] }]);
    const row = await ws.row(table, "KEEP row", { pr_note: "KEEP cell" });
    await ws.edge(table, "pr_rel", row, row);
    const role = `export_reader_${randomBytes(6).toString("hex")}`;
    const reader = new pg.Pool({ connectionString: db.url, max: 1, options: `-c role=${role}` });
    reader.on("error", () => {});
    await pool.query(`CREATE ROLE ${role} NOLOGIN`);
    try {
      await pool.query(`GRANT USAGE ON SCHEMA app, page_bodies TO ${role}`);
      for (const [table, columns] of Object.entries(SNAPSHOT_TABLES)) await pool.query(`GRANT SELECT (${columns.map((c) => `"${c}"`).join(", ")}) ON ${table} TO ${role}`);
      await expect(reader.query("SELECT * FROM app.page_share")).rejects.toThrow("permission denied");
      await expect(reader.query(`SELECT 1 FROM auth."user"`)).rejects.toThrow("permission denied");
      const { all } = await archive(ws, ann, "workspace", {}, reader);
      for (const kept of ["KEEP home text", "KEEP comment", "KEEP file bytes", "KEEP cell", "KEEP sum", "KEEP self", "KEEP view"]) expect(all).toContain(kept);
      expect(all).not.toContain("SECRET");
    } finally {
      await reader.end();
      await pool.query(`DROP OWNED BY ${role}`);
      await pool.query(`DROP ROLE ${role}`);
    }
  });

  it("names comments' authors as the app does: a member, a former member, and a deleted account", async () => {
    const ws = await TestWorkspace.create(pool, root);
    const ann = await ws.person("Ann", "owner");
    const cy = await ws.person("Cyril Gone", "member");
    const page = await ws.page("Talk", { doc: docOf(paragraph("b1", "Some text here")) });
    await ws.thread(page, "b1", ann, "from ann");
    await ws.thread(page, "b1", cy, "from cyril");
    await ws.thread(page, "b1", null, "from nobody");
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [cy]);
    const { all } = await archive(ws, ann, "workspace");
    expect(all).toContain("from cyril");
    expect(all).toContain(FORMER_MEMBER);
    expect(all).toContain(DELETED_ACCOUNT);
    expect(all).not.toContain("Cyril Gone");
  });
});

describe("negative", () => {
  it("refuses a guest, someone removed, a stranger, a demoted owner's workspace export, and a deleted workspace", async () => {
    const { ws, ann, ben } = await seeded();
    const gus = await ws.person("Gus", "guest");
    const refused = async (userId: string, scope: ExportScope) => expect(takeSnapshot(pool, { workspaceId: ws.id, userId, scope }, await workdir(), options())).rejects.toThrow("no longer lets you make this export");
    await refused(gus, "private");
    await refused(gus, "workspace");
    await refused("u_nobody", "workspace");
    await refused(ben, "workspace");
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [ben]);
    await refused(ben, "private");
    await pool.query("UPDATE app.workspace SET deleted_at = now() WHERE id = $1", [ws.id]);
    await refused(ann, "workspace");
  });

  it("holds no row reached only by a relation into a database the person can't open", async () => {
    const { ws, ann, ben } = await seeded();
    const open = await ws.page("KEEP projects", { kind: "database" });
    const closed = await ws.page("SECRET people", { kind: "database", owner: ben });
    await ws.property(open, { id: "pr_people", name: "People", type: "relation", targetDatabaseId: closed });
    const from = await ws.row(open, "KEEP project row");
    const shown = await ws.row(open, "KEEP other row");
    const to = await ws.row(closed, "SECRET person row", {}, { owner: ben });
    await ws.edge(open, "pr_people", from, to);
    const { all } = await archive(ws, ann, "workspace");
    expect(all).toContain("KEEP project row");
    expect(all).toContain("KEEP other row");
    expect(all).not.toContain("SECRET");
    expect(all).not.toContain(to);
    expect(shown).not.toBe(from);
  });

  it("leaves out a file found infected, one not checked while files are checked, and one missing, naming each", async () => {
    const ws = await TestWorkspace.create(pool, root);
    const ann = await ws.person("Ann", "owner");
    const page = await ws.page("Files");
    await ws.file(page, "good.txt", "good bytes", { verdict: "clean" });
    await ws.file(page, "bad.txt", "bad bytes", { verdict: "infected" });
    await ws.file(page, "new.txt", "new bytes");
    await ws.file(page, "lost.txt", "lost bytes", { verdict: "clean", missing: true });
    const { all, index } = await archive(ws, ann, "workspace", { scanned: true });
    expect(all).toContain("good bytes");
    for (const left of ["bad bytes", "new bytes", "lost bytes"]) expect(all).not.toContain(left);
    expect(index.filesLeftOut).toEqual(["bad.txt: found to hold malware", "lost.txt: missing from the server", "new.txt: not yet checked for malware"]);
    expect(all).toContain("lost.txt: missing from the server");
    const off = await archive(ws, ann, "workspace");
    expect(off.all).toContain("new bytes");
    expect(off.all).not.toContain("bad bytes");
  });

  it("holds no title of a page someone may not open, though a page they may open mentions it", async () => {
    const { ws, ann, bens } = await seeded();
    await ws.page("KEEP mentions", { doc: docOf({ type: "paragraph", attrs: { id: "b1" }, content: [{ type: "text", text: "KEEP see " }, { type: "mention", attrs: { kind: "page", targetId: bens } }] }) });
    const { all } = await archive(ws, ann, "workspace");
    expect(all).toContain("KEEP see ");
    expect(all).not.toContain("SECRET");
  });
});

describe("negative, secrets and what pages reach", () => {
  it("holds none of the workspace's secrets, sessions, invites, links, tokens or keys", async () => {
    const { ws, ann, home } = await seeded();
    const hex = (n: number) => randomBytes(n).toString("hex");
    const secrets = { session: `SECRET${hex(16)}`, link: hex(32), hint: "zq9Z", token: `fw_${hex(3)}`, name: "SECRET token name", key: `SECRET${hex(20)}` };
    await pool.query(`INSERT INTO auth."session" (id, "expiresAt", token, "createdAt", "updatedAt", "userId") VALUES ('s_secret', now() + interval '1 day', $1, now(), now(), $2)`, [secrets.session, ann]);
    await pool.query("INSERT INTO app.page_link (id, page_id, workspace_id, created_by) VALUES ('l_SECRETlink', $1, $2, $3)", [home, ws.id, ann]);
    await pool.query("INSERT INTO app.page_link_token (link_id, token_hash) VALUES ('l_SECRETlink', $1)", [secrets.link]);
    await pool.query("INSERT INTO app.api_token (id, workspace_id, user_id, name, level, hash, prefix) VALUES ($1, $2, $3, $4, 'read', $5, $6)", [`tok_${hex(12)}`, ws.id, ann, secrets.name, randomBytes(32), secrets.token]);
    await pool.query("INSERT INTO app.ai_setting (workspace_id, mode, sealed_key, key_hint) VALUES ($1, 'anthropic-key', $2, $3)", [ws.id, Buffer.from(secrets.key), secrets.hint]);
    const { secret } = await createInvite(pool, ws.id, { role: "member" });
    const invite = (await pool.query<{ id: string }>("SELECT id FROM app.invite WHERE workspace_id = $1", [ws.id])).rows[0]!.id;
    const { all } = await archive(ws, ann, "workspace");
    expect(all).toContain(home);
    for (const [what, no] of Object.entries({ ...secrets, invite, inviteSecret: secret })) expect(all.includes(no), what).toBe(false);
    expect(all).not.toContain("SECRET");
  });

  it("computes a rollup in the CSV only from rows the person can open", async () => {
    const { ws, ann } = await seeded();
    const open = await ws.page("KEEP orders", { kind: "database" });
    const seen = await ws.page("KEEP items", { kind: "database" });
    await ws.property(seen, { id: "pr_price", name: "Price", type: "number" });
    await ws.property(open, { id: "pr_items", name: "Items", type: "relation", targetDatabaseId: seen });
    await ws.property(open, { id: "pr_total", name: "Total", type: "rollup", relationPropertyId: "pr_items", targetPropertyId: "pr_price", aggregate: "sum" }, "a1");
    const order = await ws.row(open, "KEEP order");
    const [one, gone] = [await ws.row(seen, "KEEP item", { pr_price: 40_123_457 }), await ws.row(seen, "SECRET item", { pr_price: 70_000_891 }, { trashed: true })];
    await ws.edge(open, "pr_items", order, one);
    await ws.edge(open, "pr_items", order, gone);
    const { all, found } = await archive(ws, ann, "workspace");
    const csv = new TextDecoder().decode([...found].find(([p]) => /orders\/.*\.csv$/.test(p))![1]);
    expect(csv).toContain("KEEP order");
    // Long enough that no id or hash holds one by chance.
    expect(csv).toContain("40123457");
    for (const no of ["SECRET", "110124348", "70000891", gone]) expect(all).not.toContain(no);
  });

  it("holds no file of a page the person can't open, though a page they can open shows it", async () => {
    const { ws, ann, bens } = await seeded();
    const file = await ws.file(bens, "SECRET-photo.png", "SECRET photo bytes");
    await ws.page("KEEP shows it", { doc: docOf(paragraph("b1", "KEEP a photo:"), { type: "image", attrs: { id: "b2", attachmentId: file, alt: "KEEP alt" } }) });
    const { all, index } = await archive(ws, ann, "workspace");
    expect(all).toContain("KEEP a photo:");
    expect(all).not.toContain("SECRET");
    expect(index.attachments.map((a) => a.id)).not.toContain(file);
  });
});

describe("edge cases", () => {
  it("exports an empty workspace, and stops before reading bodies when there is no room or it was cancelled", async () => {
    const ws = await TestWorkspace.create(pool, root);
    const ann = await ws.person("Ann", "owner");
    expect((await archive(ws, ann, "workspace")).index.pages).toEqual([]);
    const page = await ws.page("One", { doc: docOf(paragraph("b1", "text")) });
    await ws.file(page, "a.txt", "same bytes");
    await ws.file(page, "b.txt", "same bytes");
    let asked = 0;
    await expect(archive(ws, ann, "workspace", { room: async (bytes) => { asked = bytes; throw new Error("no room"); } })).rejects.toThrow("no room");
    const { rows } = await pool.query<{ n: number }>("SELECT octet_length(snapshot) AS n FROM page_bodies.page_body WHERE page_id = $1", [page]);
    // One file on disk under two names is in the archive under each.
    expect(asked).toBe(rows[0]!.n + 2 * "same bytes".length);
    await expect(archive(ws, ann, "workspace", { signal: AbortSignal.abort(new Error("cancelled")) })).rejects.toThrow("cancelled");
    expect((await pool.query("SELECT 1")).rowCount).toBe(1);
  });

  it("counts what rows, links and comments take, and a file once under each name it has", async () => {
    const ws = await TestWorkspace.create(pool, root);
    const ann = await ws.person("Ann", "owner");
    const page = await ws.page("One");
    for (const name of ["a.txt", "a.txt", "b.txt"]) await ws.file(page, name, "x".repeat(1000));
    const table = await ws.page("Table", { kind: "database" });
    await ws.property(table, { id: "pr_size", name: "Note", type: "text" });
    let asked = 0;
    const count = async () => {
      await archive(ws, ann, "workspace", { room: async (bytes) => void (asked = bytes) });
      return asked;
    };
    expect(await count()).toBe(2000);
    const rows = [await ws.row(table, "R1", { pr_size: "n".repeat(5000) }), await ws.row(table, "R2")];
    const withRows = await count();
    expect(withRows).toBeGreaterThan(7000 + 2 * 200);
    await ws.edge(table, "pr_size", rows[0]!, rows[1]!);
    expect(await count()).toBe(withRows + 200);
    await ws.thread(page, "b1", ann, "c".repeat(3000));
    expect(await count()).toBeGreaterThan(withRows + 200 + 3000);
  });

  it("stops a query under way when cancelled, and gives its connection back fit for use", async () => {
    const ws = await TestWorkspace.create(pool, root);
    const ann = await ws.person("Ann", "owner");
    await ws.page("One", { doc: docOf(paragraph("b1", "text")) });
    // Held out of the bodies by another transaction, the snapshot would wait for as long as it lasts.
    const holder = await pool.connect();
    const only = new pg.Pool({ connectionString: db.url, max: 1 });
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE page_bodies.page_body IN ACCESS EXCLUSIVE MODE");
      const stop = new AbortController();
      const taken = takeSnapshot(only, { workspaceId: ws.id, userId: ann, scope: "workspace" }, await workdir(), options({ signal: stop.signal }));
      const waiting = async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rowCount;
      await vi.waitFor(async () => expect(await waiting()).toBe(1));
      stop.abort(new Error("cancelled"));
      await expect(taken).rejects.toThrow(/^cancelled$/);
      expect(await waiting()).toBe(0);
      expect((await only.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await only.end();
    }
  });

  it("leaves no file open or made when the database can't be reached", async () => {
    const dir = await workdir();
    const away = { connect: async () => { throw new Error("no database"); } } as never;
    await expect(takeSnapshot(away, { workspaceId: "w", userId: "u", scope: "workspace" }, dir, options())).rejects.toThrow("no database");
    expect(await readdir(dir)).toEqual([]);
    const release = vi.fn();
    const dead = { connect: async () => ({ query: async () => { throw new Error("gone"); }, release }) } as never;
    await expect(takeSnapshot(dead, { workspaceId: "w", userId: "u", scope: "workspace" }, dir, options())).rejects.toThrow("gone");
    expect(release).toHaveBeenCalledWith(true);
    expect(await readdir(dir)).toEqual([]);
  });

  it("is of one moment: nothing written, changed or deleted while it is taken shows in it", async () => {
    const ws = await TestWorkspace.create(pool, root);
    const ann = await ws.person("Ann", "owner");
    const page = await ws.page("Before", { doc: docOf(paragraph("b1", "before text")) });
    const table = await ws.page("Table", { kind: "database" });
    await ws.property(table, { id: "pr_n", name: "Note", type: "text" });
    const row = await ws.row(table, "Row", { pr_n: "before cell" });
    const thread = await ws.thread(page, "b1", ann, "before comment");
    // Once the pages are read, and before their bodies, rows and comments are.
    const { all, index } = await archive(ws, ann, "workspace", {
      room: async () => {
        await ws.page("After", { doc: docOf(paragraph("b1", "after text")) });
        await pool.query("UPDATE app.page SET title = 'Renamed' WHERE id = $1", [page]);
        await ws.body(page, encodeDoc(jsonToYDoc(docOf(paragraph("b1", "after text")))));
        await pool.query(`UPDATE app.row_values SET cells = '{"pr_n": "after cell"}' WHERE id = $1`, [row]);
        await pool.query("DELETE FROM app.comment_thread WHERE id = $1", [thread]);
      },
    });
    for (const was of ["before text", "before cell", "before comment"]) expect(all).toContain(was);
    for (const now of ["after text", "after cell", "Renamed"]) expect(all).not.toContain(now);
    expect(index.pages.map((p) => p.title).sort()).toEqual(["Before", "Row", "Table"]);
  });

  it("reads bodies too big to read together in turn, each whole", async () => {
    const ws = await TestWorkspace.create(pool, root);
    const ann = await ws.person("Ann", "owner");
    const bodies = new Map<string, Buffer>();
    for (let i = 0; i < 3; i++) {
      const id = await ws.page(`Big ${i}`);
      bodies.set(id, randomBytes(5 * 1024 * 1024));
      await ws.body(id, bodies.get(id)!);
    }
    const dir = await workdir();
    await takeSnapshot(pool, { workspaceId: ws.id, userId: ann, scope: "workspace" }, dir, options());
    const spool = await SpoolReader.open(dir);
    for (const [id, bytes] of bodies) expect(Buffer.concat((await spool.body(id))!).equals(bytes)).toBe(true);
    await spool.close();
    // Each was read once.
    expect((await stat(join(dir, "records.bin"))).size).toBe(15 * 1024 * 1024);
  });

  it("writes a relation's own edges and not the backlinks the server mirrors", async () => {
    const ws = await TestWorkspace.create(pool, root);
    const ann = await ws.person("Ann", "owner");
    const a = await ws.page("A", { kind: "database" });
    const b = await ws.page("B", { kind: "database" });
    await ws.property(a, { id: "pr_ab", name: "Bs", type: "relation", targetDatabaseId: b });
    await ws.property(b, { id: "pr_ba", name: "As", type: "relation", targetDatabaseId: a });
    const [ra, rb] = [await ws.row(a, "ra"), await ws.row(b, "rb")];
    const edge = await ws.edge(a, "pr_ab", ra, rb);
    await ws.edge(b, "pr_ba", rb, ra, mirrorId(edge));
    const dir = await workdir();
    await takeSnapshot(pool, { workspaceId: ws.id, userId: ann, scope: "workspace" }, dir, options());
    const spool = await SpoolReader.open(dir);
    expect((await spool.database(a)).edges).toEqual([{ id: edge, propertyId: "pr_ab", fromRow: ra, toRow: rb }]);
    expect((await spool.database(b)).edges).toEqual([]);
    await spool.close();
  });

  it("sorts every table and column of the database into what is read and what isn't", async () => {
    const { rows } = await pool.query<{ t: string; columns: string[] }>(
      `SELECT table_schema || '.' || table_name AS t, array_agg(column_name::text ORDER BY column_name) AS columns FROM information_schema.columns
       WHERE table_schema IN ('app', 'auth', 'page_bodies', 'meta') GROUP BY 1 ORDER BY 1`,
    );
    const all = new Map(rows.map((r) => [r.t, r.columns]));
    const unread: Record<string, string[]> = {};
    for (const [table, columns] of Object.entries(SNAPSHOT_TABLES)) {
      const has = all.get(table) ?? [];
      expect(columns.filter((c) => !has.includes(c)), table).toEqual([]);
      const rest = has.filter((c) => !(columns as readonly string[]).includes(c));
      if (rest.length > 0) unread[table] = rest;
    }
    // A migration that adds a table or a column changes this, so what an export holds is decided each time.
    expect({ unread, tables: [...all.keys()].filter((t) => !Object.hasOwn(SNAPSHOT_TABLES, t)) }).toMatchSnapshot();
    expect(READABLE_PAGES_SQL).toContain("guest_page");
  });
});

/** Pictures copied from a page that is in the trash or gone (decision 0159). */
const picture = (id: string) => docOf(paragraph("t", "words"), { type: "image", attrs: { id: "i", attachmentId: id, url: null, alt: "x" } });
async function copied(owner?: string) {
  const ws = await TestWorkspace.create(pool, root);
  const ann = await ws.person("Ann", "owner");
  const ben = await ws.person("Ben", "member");
  const from = await ws.page("From");
  const id = await ws.file(from, "copied.png", `KEEP picture ${++n}`);
  const to = await ws.page("To", { doc: picture(id), ...(owner === "ann" ? { owner: ann } : {}) });
  return { ws, ann, ben, from, to, id, trash: () => pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [from]) };
}

describe("positive, files that outlive their page (decision 0159)", () => {
  it("holds a picture copied out of a page that is in the trash, or deleted, once, with the page that shows it", async () => {
    const { ws, ann, from, to, id, trash } = await copied();
    const second = await ws.page("Too", { doc: picture(id) });
    await trash();
    await lookForFiles(pool, ws.id);
    const { index, all } = await archive(ws, ann, "workspace");
    expect(index.attachments.map((f) => ({ id: f.id, on: f.pageId }))).toEqual([{ id, on: [to, second].sort()[0] }]);
    expect(all).toContain("KEEP picture");
    await pool.query("DELETE FROM app.page WHERE id = $1", [from]);
    expect((await archive(ws, ann, "workspace")).index.attachments.map((f) => f.id)).toEqual([id]);
  });
});

describe("negative, files that outlive their page (decision 0159)", () => {
  it("leaves out one shown only on someone else's Private page, and one whose own page is another's and is there", async () => {
    const mine = await copied("ann");
    await mine.trash();
    await lookForFiles(pool, mine.ws.id);
    expect((await archive(mine.ws, mine.ben, "private")).index.attachments).toEqual([]);
    expect((await archive(mine.ws, mine.ann, "private")).index.attachments.map((f) => f.id)).toEqual([mine.id]);
    const theirs = await copied();
    await pool.query("UPDATE app.page SET scope = 'private', owner_id = $2 WHERE id = $1", [theirs.from, theirs.ben]);
    await lookForFiles(pool, theirs.ws.id);
    expect((await archive(theirs.ws, theirs.ann, "workspace")).index.attachments).toEqual([]);
  });
});

describe("edge cases, files that outlive their page (decision 0159)", () => {
  it("names the page it holds that shows a file, not someone's Private page that does too", async () => {
    const { ws, ann, ben, to, id, trash } = await copied();
    await trash();
    await lookForFiles(pool, ws.id);
    // Its id sorts first.
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, scope, owner_id) VALUES ('aaa_secret', $1, 'S', 'a', 'private', $2)", [ws.id, ben]);
    await pool.query("INSERT INTO app.attachment_shown (attachment_id, page_id) VALUES ($1, 'aaa_secret')", [id]);
    expect((await archive(ws, ann, "workspace")).index.attachments.map((f) => [f.id, f.pageId])).toEqual([[id, to]]);
  });

  it("leaves out one that only a page in the trash shows, and one found to hold malware", async () => {
    const { ws, ann, to, id, trash } = await copied();
    await trash();
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [to]);
    await lookForFiles(pool, ws.id);
    expect((await archive(ws, ann, "workspace")).index.attachments).toEqual([]);
    await pool.query("UPDATE app.page SET trashed_at = NULL WHERE id = $1", [to]);
    await pool.query("INSERT INTO app.file_scan (workspace_id, content_hash, verdict, signature, scanned_at) SELECT workspace_id, content_hash, 'infected', 'Test.Sig', now() FROM app.attachment WHERE id = $1", [id]);
    const { index } = await archive(ws, ann, "workspace");
    expect([index.attachments, index.filesLeftOut]).toEqual([[], ["copied.png: found to hold malware"]]);
  });
});
