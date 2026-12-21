import { testDatabase } from "@workspace/db/testing";
import { decodeDoc, rangesOf, yDocToDoc } from "@workspace/editor";
import { FORMAT_VERSION, writeWorkspace, type ExportDatabase, type ExportPage, type ExportSource, type ExportThread } from "@workspace/export/workspace";
import { goldenWorkspace, memorySink, memorySource, type Workspace } from "@workspace/export/workspace/testing";
import { archiveOf } from "@workspace/export/workspace/testing";
import { compareExports, constructScores, formatScore, readWorkspaceExport, type ReadWorkspace } from "@workspace/import";
import { inlineHost } from "@workspace/import/testing/host";
import { writeZip } from "@workspace/import/testing/zip";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.ts";
import { DiskFiles } from "../attachments/files.ts";
import { mirrorId } from "../upload/databases.ts";
import { createInvite, ensureWorkspace } from "../invites.ts";
import { memoryTransport } from "../mail.ts";
import { authorLine, withAuthor } from "./ours.ts";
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

/**
 * PR 1's writer over a workspace in Postgres, as the member sees it: every workspace page and their own Private ones,
 * each body as our schema, each thread's anchors read back to offsets, and mirror edges left out. The export job's
 * snapshot (PR 3) adds the access rules and the limits; this reads the tables directly, so the round trip tests the
 * import and not the snapshot.
 */
async function exportFiles(ws: string, member: Browser): Promise<Map<string, Uint8Array>> {
  const name = (await pool.query<{ name: string }>("SELECT name FROM app.workspace WHERE id = $1", [ws])).rows[0]!.name;
  const people = (
    await pool.query<{ id: string; name: string }>(`SELECT u.id, u.name FROM app.workspace_member m JOIN auth."user" u ON u.id = m.user_id WHERE m.workspace_id = $1 AND m.removed_at IS NULL ORDER BY u.id`, [ws])
  ).rows;
  type Row = { id: string; parent_id: string | null; kind: ExportPage["kind"]; title: string; icon: string | null; sort_key: string; scope: string; created_at: Date; updated_at: Date };
  const rows = (
    await pool.query<Row>("SELECT id, parent_id, kind, title, icon, sort_key, scope, created_at, updated_at FROM app.page WHERE workspace_id = $1 AND trashed_at IS NULL AND (scope = 'workspace' OR owner_id = $2) ORDER BY id", [ws, member.userId])
  ).rows;
  const pages: ExportPage[] = rows.map((p) => ({ id: p.id, parentId: p.parent_id, kind: p.kind, title: p.title, icon: p.icon, sortKey: p.sort_key, private: p.scope === "private", createdAt: p.created_at.toISOString(), updatedAt: p.updated_at.toISOString() }));
  const ids = pages.map((p) => p.id);
  const attachments = (
    await pool.query<{ id: string; page_id: string; name: string; media_type: string; size: string; content_hash: string }>("SELECT id, page_id, name, media_type, size, content_hash FROM app.attachment WHERE page_id = ANY($1) ORDER BY id", [ids])
  ).rows.map((a) => ({ id: a.id, pageId: a.page_id, name: a.name, mediaType: a.media_type, size: Number(a.size), sha256: a.content_hash }));
  const bytes = new Map<string, Uint8Array>();
  for (const a of attachments) {
    const chunks: Buffer[] = [];
    for await (const chunk of (await files.open(ws, a.sha256))!) chunks.push(chunk as Buffer);
    bytes.set(a.id, new Uint8Array(Buffer.concat(chunks)));
  }
  const ydoc = async (pageId: string) => {
    const row = (await pool.query<{ snapshot: Uint8Array }>("SELECT snapshot FROM page_bodies.page_body WHERE page_id = $1", [pageId])).rows[0];
    return row === undefined ? null : decodeDoc(row.snapshot);
  };
  const source: ExportSource = {
    workspace: { id: ws, name },
    exportedAt: "2026-12-21T12:00:00.000Z",
    exporter: people.find((p) => p.id === member.userId)!,
    people,
    pages,
    attachments,
    leftOut: [],
    filesLeftOut: [],
    body: async (pageId) => {
      const doc = await ydoc(pageId);
      return doc === null ? null : yDocToDoc(doc).toJSON();
    },
    database: async (databaseId): Promise<ExportDatabase> => {
      const q = <T extends object>(sql: string) => pool.query<T>(sql, [databaseId]).then((r) => r.rows);
      const edges = await q<{ id: string; property_id: string; from_row: string; to_row: string }>("SELECT id, property_id, from_row, to_row FROM app.relation_edge WHERE workspace_id = (SELECT workspace_id FROM app.page WHERE id = $1)");
      const mirrors = new Set(edges.map((e) => mirrorId(e.id)));
      const own = await q<{ id: string }>("SELECT id FROM app.relation_edge WHERE database_id = $1");
      const mine = new Set(own.map((e) => e.id));
      return {
        id: databaseId,
        properties: (await q<{ position: string; property: never }>("SELECT position, property FROM app.database_property WHERE database_id = $1 ORDER BY position, id")).map((p) => ({ position: p.position, property: p.property })),
        formulas: (await q<{ id: string; language_version: number; source: string; disabled: boolean }>("SELECT id, language_version, source, disabled FROM app.formula_definition WHERE database_id = $1 ORDER BY id")).map((f) => ({ propertyId: f.id, languageVersion: f.language_version, source: f.source, disabled: f.disabled })),
        views: (await q<{ position: string; view: never }>("SELECT position, view FROM app.database_view WHERE database_id = $1 ORDER BY position, id")).map((v) => ({ position: v.position, view: v.view })),
        rows: (await q<{ id: string; cells: Record<string, unknown>; unconverted: Record<string, unknown> }>("SELECT id, cells, unconverted FROM app.row_values WHERE database_id = $1 ORDER BY id")).map((r) => ({ id: r.id, cells: r.cells, unconverted: r.unconverted })),
        edges: edges.filter((e) => mine.has(e.id) && !mirrors.has(e.id)).map((e) => ({ id: e.id, propertyId: e.property_id, fromRow: e.from_row, toRow: e.to_row })),
      };
    },
    threads: async (pageId): Promise<ExportThread[]> => {
      const threads = (
        await pool.query<{ id: string; block_id: string; anchor_start: string | null; anchor_end: string | null; quote: string; created_at: Date; resolved_at: Date | null }>(
          "SELECT id, block_id, anchor_start, anchor_end, quote, created_at, resolved_at FROM app.comment_thread WHERE page_id = $1 ORDER BY created_at, id",
          [pageId],
        )
      ).rows;
      const doc = await ydoc(pageId);
      const out: ExportThread[] = [];
      for (const t of threads) {
        const range = t.anchor_start === null || doc === null ? null : rangesOf(doc, [{ start: t.anchor_start, end: t.anchor_end! }])[0]!;
        const comments = (
          await pool.query<{ id: string; author_id: string | null; name: string | null; created_at: Date; edited_at: Date | null; body: unknown }>(
            `SELECT c.id, c.author_id, u.name, c.created_at, c.edited_at, c.body FROM app.comment c LEFT JOIN auth."user" u ON u.id = c.author_id WHERE c.thread_id = $1 ORDER BY c.created_at, c.id`,
            [t.id],
          )
        ).rows;
        out.push({
          id: t.id,
          blockId: t.block_id,
          start: range?.start ?? null,
          end: range?.end ?? null,
          quote: t.quote,
          createdAt: t.created_at.toISOString(),
          resolvedAt: t.resolved_at?.toISOString() ?? null,
          comments: comments.map((c) => ({ id: c.id, authorId: c.author_id, authorName: c.name ?? "A former member", createdAt: c.created_at.toISOString(), editedAt: c.edited_at?.toISOString() ?? null, body: c.body })),
        });
      }
      return out;
    },
  };
  const sink = memorySink(bytes);
  await writeWorkspace(source, sink);
  return sink.files;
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
