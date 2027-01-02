import { testDatabase } from "@workspace/db/testing";
import { decodeDoc, rangesOf, yDocToDoc } from "@workspace/editor";
import { FORMAT_VERSION, writeWorkspace, type ExportThread } from "@workspace/export/workspace";
import { goldenWorkspace, memorySink, memorySource, type Workspace } from "@workspace/export/workspace/testing";
import { archiveOf } from "@workspace/export/workspace/testing";
import { compareExports, constructScores, formatScore, openDrop, readWorkspaceExport, type ReadWorkspace } from "@workspace/import";
import { inlineHost } from "@workspace/import/testing/host";
import { writeZip } from "@workspace/import/testing/zip";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.ts";
import { DiskFiles } from "../attachments/files.ts";
import { buildArchive } from "../exports/archive.ts";
import { takeSnapshot } from "../exports/snapshot.ts";
import { createInvite, ensureWorkspace } from "../invites.ts";
import { memoryTransport } from "../mail.ts";
import { authorLine, newIdFor, withAuthor } from "./ours.ts";
import { loadJob } from "./jobs.ts";
import { RawFiles } from "./raw.ts";
import { writeJob } from "./write.ts";
import { ImportRunner } from "./runner.ts";

/**
 * Importing a whole-workspace export through the API (docs/design/workspace-export.md, "Importing it back"; decision
 * 0119): the golden workspace exported, uploaded as a folder or a ZIP, read on its own path, and written with new ids,
 * its Private pages into the importer's Private section, its databases whole, and its comments by the importer,
 * quietly, anchored where they were.
 */

// Whole imports, some twice and one of 500 replies, written through Postgres: seconds each, more under coverage.
vi.setConfig({ testTimeout: 60_000 });

const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
const QUOTA = 1024 * 1024;
let root: string;
let files: DiskFiles;
const files_ = () => files;
let raw: RawFiles;
let runner: ImportRunner;
let app: FastifyInstance;
/** The same server with no runner: a job started there waits for the test to write it. */
let manual: FastifyInstance;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-export-import-"));
  files = new DiskFiles(root);
  raw = new RawFiles(join(root, "imports"));
  runner = new ImportRunner({ pool, raw, files, quotaBytes: QUOTA, host: inlineHost });
  manual = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, files, attachmentLimits: { maxBytes: 16 * 1024, quotaBytes: QUOTA }, imports: { raw, runner: null } });
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, files, attachmentLimits: { maxBytes: 16 * 1024, quotaBytes: QUOTA }, imports: { raw, runner } });
});
afterAll(async () => {
  await runner.stop();
  await app.close();
  await manual.close();
  await db.drop();
  await rm(root, { recursive: true, force: true });
});

type Call = (method: string, url: string, payload?: Buffer | object, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
type Browser = { call: Call; userId: string };
let count = 0;
async function signedIn(workspace: string, role: "owner" | "member" = "member", server: () => FastifyInstance = () => app): Promise<Browser> {
  const n = ++count;
  const email = `export-import${n}@example.test`;
  const jar = new Map<string, string>();
  const call: Call = async (method, url, payload, headers = {}) => {
    const all: Record<string, string> = { "x-real-ip": `10.8.0.${n}`, origin: ORIGIN, "x-workspace-id": workspace, ...headers };
    if (jar.size > 0) all["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await server().inject({ method: method as "POST", url, headers: all, ...(payload === undefined ? {} : { payload }) });
    const set = res.headers["set-cookie"];
    for (const line of set === undefined ? [] : Array.isArray(set) ? set : [set]) {
      const pair = line.split(";")[0]!;
      const [name, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
      if (value === "") jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
  const { secret } = await createInvite(pool, workspace, { role });
  expect((await call("POST", "/api/invites/start", { invite: secret })).statusCode).toBe(200);
  expect((await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode).toBe(200);
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  expect((await call("POST", "/api/auth/sign-in/email-otp", { email, otp: code })).statusCode).toBe(200);
  expect((await call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Importer ${n}` })).statusCode).toBe(200);
  return { call, userId: (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id };
}

let wsN = 0;
async function workspace(server: () => FastifyInstance = () => app): Promise<{ id: string; member: Browser; other: Browser }> {
  const id = `w_export_import_${++wsN}`;
  await ensureWorkspace(pool, id, `Export imports ${wsN}`);
  return { id, member: await signedIn(id, "member", server), other: await signedIn(id, "owner", server) };
}

/** The golden workspace exported, as the files of a folder; changed first, when a test needs more of something. */
async function exported(change: (w: Workspace) => Workspace = (w) => w): Promise<Map<string, Uint8Array>> {
  const w = change(await goldenWorkspace());
  const sink = memorySink(w.bytes);
  await writeWorkspace(memorySource(w), sink);
  return sink.files;
}
const GOLDEN = await exported();
const GOLDEN_READ = await readWorkspaceExport(archiveOf(GOLDEN));
/** The golden workspace with more threads on Q1's first paragraph. */
const withThreads = (...more: ExportThread[]) => (w: Workspace): Workspace => ({ ...w, threads: new Map([...w.threads, ["pg_q1", [...(w.threads.get("pg_q1") ?? []), ...more]]]) });
const reply = (id: string, text: unknown[], at = "2026-12-03T09:00:00.000Z") => ({ id, authorId: "u_ada", authorName: "Ada Lovelace", createdAt: at, editedAt: null, body: { type: "doc", content: [{ type: "paragraph", content: text }] } });

type Upload = { path: string; bytes: Uint8Array };
const asFolder = (files: ReadonlyMap<string, Uint8Array>, top = "Golden/"): Upload[] => [...files].map(([path, bytes]) => ({ path: top + path, bytes }));
const json = <T = Record<string, any>>(res: LightMyRequestResponse): T => res.json() as T;

async function readied(b: Browser, uploads: Upload[], destination: "top" | "private" = "top"): Promise<{ id: string; view: Record<string, any> }> {
  const made = await b.call("POST", "/api/imports", { destination, sourceKey: `golden ${++count}` });
  expect(made.statusCode, made.body).toBe(201);
  const id = json<{ id: string }>(made).id;
  for (const u of uploads) {
    const res = await b.call("PUT", `/api/imports/${id}/files?path=${encodeURIComponent(u.path)}&offset=0&size=${u.bytes.length}`, Buffer.from(u.bytes), { "content-type": "application/octet-stream" });
    expect(res.statusCode, res.body).toBe(200);
  }
  expect((await b.call("POST", `/api/imports/${id}/read`, {})).statusCode).toBe(200);
  await runner.kick();
  return { id, view: json(await b.call("GET", `/api/imports/${id}`)) };
}
async function imported(b: Browser, uploads: Upload[], destination: "top" | "private" = "top"): Promise<Record<string, any>> {
  const { id, view } = await readied(b, uploads, destination);
  expect(view["state"], JSON.stringify(view["problem"])).toBe("ready");
  const started = await b.call("POST", `/api/imports/${id}/start`, {});
  expect(started.statusCode, started.body).toBe(200);
  await runner.kick();
  return json(await b.call("GET", `/api/imports/${id}`));
}

type PageRow = { id: string; parent_id: string | null; title: string; kind: string; scope: string; owner_id: string | null; created_by: string };
const pagesOf = async (ws: string) => (await pool.query<PageRow>("SELECT id, parent_id, title, kind, scope, owner_id, created_by FROM app.page WHERE workspace_id = $1 ORDER BY sort_key COLLATE \"C\", id", [ws])).rows;
const byTitle = (pages: readonly PageRow[], title: string) => pages.find((p) => p.title === title)!;
const ydocOf = async (pageId: string) => decodeDoc((await pool.query<{ snapshot: Uint8Array }>("SELECT snapshot FROM page_bodies.page_body WHERE page_id = $1", [pageId])).rows[0]!.snapshot);
const textOf = (node: unknown): string => {
  const n = node as { text?: string; content?: unknown[] };
  return (n.text ?? "") + (n.content ?? []).map(textOf).join("");
};

describe("positive", () => {
  it("shows what an export holds before it starts, read on its own path", async () => {
    const w = await workspace();
    const { view } = await readied(w.member, asFolder(GOLDEN));
    expect(view["state"]).toBe("ready");
    const golden = GOLDEN_READ.pages;
    expect(view["preview"]["export"]).toEqual({
      workspace: "Golden",
      exportedAt: "2026-12-21T12:00:00.000Z",
      counts: { pages: golden.filter((p) => p.kind === "page").length, databases: 2, rows: 5, comments: 4, files: 3, private: golden.filter((p) => p.private && p.parentId === null).length },
      notes: 0,
    });
    expect(view["preview"]["databases"]).toEqual([]);
  });

  it("writes the whole workspace as the importer: pages, Private pages into their Private section, bodies, files and databases", async () => {
    const w = await workspace();
    const done = await imported(w.member, asFolder(GOLDEN));
    expect(done["state"], JSON.stringify(done["problem"])).toBe("done");
    expect(done["result"]["counts"]).toMatchObject({ databases: 2, rows: 5, attachments: 3 });
    const pages = await pagesOf(w.id);
    expect(pages.length).toBe(GOLDEN_READ.pages.length);
    expect(done["result"]["counts"]).toEqual({ pages: GOLDEN_READ.pages.filter((p) => p.kind === "page").length, databases: 2, rows: 5, attachments: 3 });
    for (const p of pages) expect(p.created_by).toBe(w.member.userId);
    expect(byTitle(pages, "Mine")).toMatchObject({ scope: "private", owner_id: w.member.userId, parent_id: null });
    expect(byTitle(pages, "Plans")).toMatchObject({ scope: "workspace", parent_id: null });
    expect(byTitle(pages, "Q1").parent_id).toBe(byTitle(pages, "Plans").id);
    // The body is the export's, with its files under new ids that the workspace holds.
    const q1 = byTitle(pages, "Q1");
    const body = yDocToDoc(await ydocOf(q1.id)).toJSON() as { content: unknown[] };
    expect(textOf(body)).toContain("Bold");
    const files = (await pool.query<{ id: string; page_id: string }>("SELECT id, page_id FROM app.attachment WHERE workspace_id = $1 ORDER BY name, id", [w.id])).rows;
    expect(files).toHaveLength(3);
    expect(JSON.stringify(body)).toContain(files.find((f) => f.page_id === q1.id)!.id);
    // Databases: their properties, formulas, cells, relations both ways, and views.
    const tasks = byTitle(pages, "Tasks");
    const props = (await pool.query<{ type: string }>("SELECT property->>'type' AS type FROM app.database_property WHERE database_id = $1", [tasks.id])).rows.map((r) => r.type).sort();
    expect(props).toEqual(["checkbox", "date", "formula", "formula", "formula", "multiSelect", "number", "number", "person", "relation", "select", "text", "url"]);
    expect((await pool.query("SELECT 1 FROM app.formula_definition WHERE database_id = $1", [tasks.id])).rowCount).toBe(3);
    // A formula an admin had turned off stays off.
    const off = await pool.query<{ name: string }>("SELECT p.property->>'name' AS name FROM app.formula_definition f JOIN app.database_property p ON p.id = f.id WHERE f.database_id = $1 AND f.disabled", [tasks.id]);
    expect(off.rows.map((r) => r.name)).toEqual(["Uses old"]);
    // The property the export had deleted is deleted here too, so it can be restored.
    const gone = await pool.query<{ name: string }>("SELECT property->>'name' AS name FROM app.database_property WHERE database_id = $1 AND property->>'deletedAt' IS NOT NULL", [tasks.id]);
    expect(gone.rows.map((r) => r.name)).toEqual(["Old"]);
    expect((await pool.query("SELECT 1 FROM app.relation_edge WHERE workspace_id = $1", [w.id])).rowCount).toBe(6);
    expect((await pool.query("SELECT 1 FROM app.database_view WHERE workspace_id = $1", [w.id])).rowCount).toBe(3);
    const login = byTitle(pages, "Fix the login");
    const cells = (await pool.query<{ cells: Record<string, unknown> }>("SELECT cells FROM app.row_values WHERE id = $1", [login.id])).rows[0]!.cells;
    expect(Object.values(cells).length).toBeGreaterThan(3);
  });

  it("writes comments by the importer, quietly, each naming its author, anchored where they were, resolved as they were", async () => {
    const w = await workspace();
    await imported(w.member, asFolder(GOLDEN));
    const q1 = byTitle(await pagesOf(w.id), "Q1");
    const threads = (
      await pool.query<{ id: string; block_id: string; anchor_start: string | null; anchor_end: string | null; resolved: boolean; created_by: string }>(
        "SELECT id, block_id, anchor_start, anchor_end, resolved_at IS NOT NULL AS resolved, created_by FROM app.comment_thread WHERE page_id = $1 ORDER BY block_id",
        [q1.id],
      )
    ).rows;
    expect(threads.map((t) => [t.block_id, t.resolved, t.created_by])).toEqual([
      ["b_h", false, w.member.userId],
      ["b_last", false, w.member.userId],
      ["b_p1", true, w.member.userId],
    ]);
    const ranged = threads.filter((t) => t.anchor_start !== null);
    const ydoc = await ydocOf(q1.id);
    expect(rangesOf(ydoc, ranged.map((t) => ({ start: t.anchor_start!, end: t.anchor_end! })))).toEqual([
      { blockId: "b_last", start: 15, end: 20 },
      { blockId: "b_p1", start: 0, end: 4 },
    ]);
    const comments = (await pool.query<{ author_id: string; body: { content: unknown[] } }>("SELECT author_id, body FROM app.comment WHERE page_id = $1 ORDER BY created_at, id", [q1.id])).rows;
    expect(comments).toHaveLength(4);
    for (const c of comments) expect(c.author_id).toBe(w.member.userId);
    // In the order the app shows them, by time and then id: as they were written.
    const shown = await pool.query<{ body: { content: unknown[] } }>("SELECT c.body FROM app.comment c JOIN app.comment_thread t ON t.id = c.thread_id WHERE t.page_id = $1 AND t.block_id = 'b_p1' ORDER BY c.created_at, c.id", [q1.id]);
    expect(shown.rows.map((c) => textOf(c.body.content[0]).split(", ")[0])).toEqual(["Ada Lovelace", "A former member"]);
    // Who wrote each reply, as its first line says; an author whose account is gone keeps the name the export gave.
    const lines = comments.map((c) => textOf(c.body.content[0]));
    expect(lines.map((l) => l.split(", ")[0]).sort()).toEqual(["A former member", "Ada Lovelace", "Lin", "Lin"]);
    for (const l of lines) expect(l).toMatch(/, \d{1,2} [A-Z][a-z]+ 2026 \d\d:\d\d UTC$/);
    expect((await pool.query("SELECT 1 FROM app.notification WHERE workspace_id = $1", [w.id])).rowCount).toBe(0);
  });

  it("reads the same export from a ZIP", async () => {
    const w = await workspace();
    const zip = writeZip([...GOLDEN].map(([name, data]) => ({ name: `Golden/${name}`, data })));
    const done = await imported(w.member, [{ path: "golden.zip", bytes: zip }]);
    expect(done["state"], JSON.stringify(done["problem"])).toBe("done");
    expect(done["result"]["counts"]["attachments"]).toBe(3);
  });
});

describe("negative", () => {
  it("fails an export of a version it doesn't know, saying so, rather than reading it as loose files", async () => {
    const w = await workspace();
    const newer = new Map(GOLDEN);
    const manifest = new TextDecoder().decode(newer.get("workspace.yaml")).replace(`version: ${FORMAT_VERSION}`, `version: ${FORMAT_VERSION + 1}`);
    newer.set("workspace.yaml", new TextEncoder().encode(manifest));
    const { view } = await readied(w.member, asFolder(newer));
    expect(view["state"]).toBe("failed");
    expect(view["problem"]).toBe(`This export can't be imported: the export is version ${FORMAT_VERSION + 1}, newer than this app reads (${FORMAT_VERSION}).`);
  });

  it("reads a workspace.yaml of another kind as any other file", async () => {
    const w = await workspace();
    const { view } = await readied(w.member, [
      { path: "Notes/workspace.yaml", bytes: new TextEncoder().encode("format: something-else\n") },
      { path: "Notes/a.md", bytes: new TextEncoder().encode("# A") },
    ]);
    expect(view["state"]).toBe("ready");
    expect(view["preview"]["export"]).toBeUndefined();
    expect(view["preview"]["counts"]["pages"]).toBe(1);
  });

  it("never names anything already in the workspace: a second import is a second copy", async () => {
    const w = await workspace();
    await imported(w.member, asFolder(GOLDEN));
    const first = new Set((await pagesOf(w.id)).map((p) => p.id));
    await imported(w.member, asFolder(GOLDEN));
    const all = await pagesOf(w.id);
    expect(all.length).toBe(first.size * 2);
    expect(all.filter((p) => p.title === "Plans")).toHaveLength(2);
  });
});

describe("edge cases", () => {
  it("imports into the importer's Private section whole, where nobody else sees it", async () => {
    const w = await workspace();
    const done = await imported(w.member, asFolder(GOLDEN), "private");
    expect(done["state"], JSON.stringify(done["problem"])).toBe("done");
    for (const p of await pagesOf(w.id)) expect([p.scope, p.owner_id]).toEqual(["private", w.member.userId]);
  });

  it("keeps a mention and a person cell of someone the workspace has, and writes anyone else's name", async () => {
    const mentionsOf = async (ws: string) => {
      const pages = await pagesOf(ws);
      const body = JSON.stringify(yDocToDoc(await ydocOf(byTitle(pages, "Q1").id)).toJSON());
      const person = (await pool.query<{ cells: Record<string, unknown> }>("SELECT cells FROM app.row_values WHERE id = $1", [byTitle(pages, "Fix the login").id])).rows[0]!.cells;
      return { body, person: Object.values(person).filter((v) => v === "u_ada") };
    };
    // Ada is a member of one workspace, under the id the export knows her by; the other has never heard of her.
    const withAda = await workspace();
    const mentioning = await exported(withThreads({ id: "th_ask", blockId: "b_p1", start: 0, end: 4, quote: "Bold", createdAt: "2026-12-03T09:00:00.000Z", resolvedAt: null, comments: [reply("cm_ask", [{ type: "text", text: "Over to " }, { type: "mention", attrs: { kind: "user", targetId: "u_ada" } }])] }));
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u_ada', 'Ada', 'ada@example.test', true) ON CONFLICT (id) DO NOTHING`);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, 'u_ada', 'member')", [withAda.id]);
    const without = await workspace();
    expect((await imported(withAda.member, asFolder(mentioning)))["state"]).toBe("done");
    expect((await imported(without.member, asFolder(GOLDEN)))["state"]).toBe("done");
    const kept = await mentionsOf(withAda.id);
    expect(kept.body).toContain('"targetId":"u_ada"');
    expect(kept.person).toEqual(["u_ada"]);
    const named = await mentionsOf(without.id);
    expect(named.body).not.toContain("u_ada");
    expect(named.body).toContain("@Ada Lovelace");
    expect(named.person).toEqual([]);
    // Ada is mentioned in a comment and on a page, and is a member: still, nobody is told.
    const said = (await pool.query<{ body: unknown }>("SELECT body FROM app.comment WHERE workspace_id = $1", [withAda.id])).rows.map((r) => JSON.stringify(r.body));
    expect(said.filter((b) => b.includes('"targetId":"u_ada"'))).toHaveLength(1);
    expect((await pool.query("SELECT 1 FROM app.notification WHERE workspace_id = ANY($1)", [[withAda.id, without.id]])).rowCount).toBe(0);
  });
});

/** The workspace exported as the server exports it (exports/), as the member sees it: the ZIP's files, less its folder. */
async function exportFiles(ws: string, member: Browser): Promise<Map<string, Uint8Array>> {
  // Only owners and admins export a whole workspace.
  await pool.query("UPDATE app.workspace_member SET role = 'admin' WHERE workspace_id = $1 AND user_id = $2 AND role = 'member'", [ws, member.userId]);
  const dir = await mkdtemp(join(root, "export-"));
  await takeSnapshot(pool, { workspaceId: ws, userId: member.userId, scope: "workspace" }, dir, { scanned: false, has: (w, hash) => files.has(w, hash), room: async () => {} });
  await buildArchive({ dir, out: join(dir, "export.zip"), files: root });
  const { files: entries } = await openDrop([{ path: "export.zip", file: new Blob([await readFile(join(dir, "export.zip"))]) }]);
  return new Map(await Promise.all(entries.map(async (e) => [e.path.slice(e.path.indexOf("/") + 1), await e.read(e.size)] as const)));
}
const exportFromPostgres = async (ws: string, member: Browser): Promise<ReadWorkspace> => readWorkspaceExport(archiveOf(await exportFiles(ws, member)));

/** A comment as an import writes it: a first line naming who wrote it and when. */
const asImported = (c: { authorName: string; createdAt: string; body: unknown }) => withAuthor(c.body, authorLine(c.authorName, c.createdAt)).body;
const lost = (items: ReturnType<typeof compareExports>) => Object.fromEntries(items.filter((i) => i.outcome !== "exact").map((i) => [i.construct, i.count]));

describe("edge cases", () => {
  it("round-trips through Postgres: the golden export imported, exported, imported and exported again is the same", async () => {
    const golden = await readWorkspaceExport(archiveOf(GOLDEN));
    const a = await workspace();
    expect((await imported(a.member, asFolder(GOLDEN)))["state"]).toBe("done");
    const first = await exportFromPostgres(a.id, a.member);
    // Into the database, what our tables can't hold is lost, and only that: a thread on the page as a whole is on its
    // first block, and the people this workspace hasn't are their names.
    const into = compareExports(golden, first, { comment: asImported, person: () => null });
    expect(lost(into)).toEqual({ comment: 1, thread: 1 });
    expect(formatScore(constructScores(into))).toBeGreaterThan(0.99);
    // Out and in again, nothing is lost: every page, block, file, property, cell, edge, view, thread and anchor.
    const b = await workspace();
    const zip = writeZip([...(await exportFiles(a.id, a.member))].map(([name, data]) => ({ name: `Again/${name}`, data })));
    expect((await imported(b.member, [{ path: "again.zip", bytes: zip }]))["state"]).toBe("done");
    const second = await exportFromPostgres(b.id, b.member);
    const again = compareExports(first, second, { comment: asImported });
    expect(lost(again)).toEqual({});
    expect(formatScore(constructScores(again))).toBe(1);
    expect(second.pages.length).toBe(first.pages.length);
    expect([...second.threads.values()].flat().map((t) => [t.blockId, t.start, t.end]).sort()).toEqual([...first.threads.values()].flat().map((t) => [t.blockId, t.start, t.end]).sort());
  });
});

describe("edge cases", () => {
  it("anchors a thread written in a later batch than its page, and resumes a stopped import without writing anything twice", async () => {
    // 498 replies: too many to share the page's batch, so the thread comes in one of its own, after the page's.
    const many = Array.from({ length: 498 }, (_, i) => reply(`cm_m${i}`, [{ type: "text", text: `r${i}` }], new Date(Date.UTC(2026, 11, 3, 9) + i * 1000).toISOString()));
    const files = await exported(withThreads({ id: "th_long", blockId: "b_p1", start: 1, end: 3, quote: "ol", createdAt: "2026-12-03T09:00:00.000Z", resolvedAt: null, comments: many }));
    const w = await workspace(() => manual);
    const { id } = await readied(w.member, asFolder(files));
    expect((await w.member.call("POST", `/api/imports/${id}/start`, {})).statusCode).toBe(200);
    const first = (await loadJob(pool, id))!;
    let batches = 0;
    await writeJob({ pool, raw, files: files_(), quotaBytes: QUOTA, stopping: () => batches++ >= 1 }, first);
    expect((await loadJob(pool, id))!).toMatchObject({ state: "writing", cursor: 1 });
    await runner.kick();
    expect((await loadJob(pool, id))!, JSON.stringify(await loadJob(pool, id))).toMatchObject({ state: "done" });
    const q1 = byTitle(await pagesOf(w.id), "Q1");
    expect((await pagesOf(w.id)).length).toBe(GOLDEN_READ.pages.length);
    const counted = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM app.comment WHERE page_id = $1", [q1.id]);
    expect(counted.rows[0]!.n).toBe(4 + 498);
    const long = (await pool.query<{ anchor_start: string; anchor_end: string }>("SELECT t.anchor_start, t.anchor_end FROM app.comment_thread t WHERE t.page_id = $1 AND t.quote = 'ol'", [q1.id])).rows;
    expect(long).toHaveLength(1);
    expect(rangesOf(await ydocOf(q1.id), [{ start: long[0]!.anchor_start, end: long[0]!.anchor_end }])).toEqual([{ blockId: "b_p1", start: 1, end: 3 }]);
  });

  it.each([
    ["this server", false],
    ["an older server, which gave rows ids in no order", true],
  ])("finishes an import that %s started, stopped after its pages were written: every row with its own cells and links", async (_who, older) => {
    const w = await workspace(() => manual);
    const { id } = await readied(w.member, asFolder(GOLDEN));
    expect((await w.member.call("POST", `/api/imports/${id}/start`, {})).statusCode).toBe(200);
    if (older) await pool.query("UPDATE app.import_job SET choices = choices #- '{ours,rowsInOrder}' WHERE id = $1", [id]);
    let batches = 0;
    await writeJob({ pool, raw, files: files_(), quotaBytes: QUOTA, stopping: () => batches++ >= 1 }, (await loadJob(pool, id))!);
    const rows = async () => (await pagesOf(w.id)).filter((p) => p.kind === "row").map((p) => p.id).sort();
    const early = await rows();
    expect(early).toHaveLength(5);
    expect((await pool.query("SELECT 1 FROM app.row_values WHERE workspace_id = $1", [w.id])).rowCount).toBe(0);
    const hashedIds = ["pr_1", "pr_2", "rw_1", "rw_2", "rw_3"].map((r) => newIdFor(id)("page", r)).sort();
    if (older) expect(early).toEqual(hashedIds);
    else expect(early.some((r) => hashedIds.includes(r))).toBe(false);
    await runner.kick();
    expect(await loadJob(pool, id)).toMatchObject({ state: "done", problem: null });
    expect(await rows()).toEqual(early);
    // As it was in the workspace it came from: nothing lost, and every cell and link on the row it was on.
    const back = await exportFromPostgres(w.id, w.member);
    expect(lost(compareExports(GOLDEN_READ, back, { comment: asImported, person: () => null }))).toEqual({ comment: 1, thread: 1 });
    const links = (r: ReadWorkspace) => {
      const title = new Map(r.pages.map((p) => [p.id, p.title]));
      return r.databases.flatMap((d) => d.edges.map((e) => [title.get(e.fromRow), title.get(e.toRow)].join(" > "))).sort();
    };
    expect(links(back)).toEqual(links(GOLDEN_READ));
    expect(links(back)).toHaveLength(3);
  });

  it("treats someone removed from the workspace as anyone else: their name, not a person, so the import isn't refused", async () => {
    const w = await workspace();
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u_ada', 'Ada', 'ada@example.test', true) ON CONFLICT (id) DO NOTHING`);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ($1, 'u_ada', 'member', now())", [w.id]);
    const done = await imported(w.member, asFolder(GOLDEN));
    expect(done["state"], JSON.stringify(done["problem"])).toBe("done");
    const cells = (await pool.query<{ cells: Record<string, unknown> }>("SELECT cells FROM app.row_values WHERE id = $1", [byTitle(await pagesOf(w.id), "Fix the login").id])).rows[0]!.cells;
    expect(Object.values(cells)).not.toContain("u_ada");
  });

  it("finds an export's files two folders deep, as an unzipper's own folder leaves it", async () => {
    const w = await workspace();
    const done = await imported(w.member, asFolder(GOLDEN, "Downloads/Golden/"));
    expect(done["state"], JSON.stringify(done["problem"])).toBe("done");
    expect(done["result"]["counts"]["attachments"]).toBe(3);
    expect(done["result"]["left"]).toEqual([]);
  });
});
