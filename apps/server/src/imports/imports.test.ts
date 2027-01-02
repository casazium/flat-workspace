import { loadPageAccess } from "@workspace/db/access";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { testDatabase } from "@workspace/db/testing";
import { decodeDoc, yDocToDoc } from "@workspace/editor";
import { inlineHost } from "@workspace/import/testing/host";
import { writeZip } from "@workspace/import/testing/zip";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { DiskFiles } from "../attachments/files.ts";
import { createInvite, ensureWorkspace } from "../invites.ts";
import { memoryTransport } from "../mail.ts";
import { loadJob, MAX_PIECE_BYTES, saveDraft } from "./jobs.ts";
import { BATCH_OPS, pageIdFor, planImport, rowIdFor } from "./plan.ts";
import { RawFiles } from "./raw.ts";
import { ImportRunner, LEASE_S, SERVER_PROBLEM, sweepImports } from "./runner.ts";
import { SCANNER_GAVE_UP, SCANNER_WAIT_MS, writeJob } from "./write.ts";
import { clamd } from "../scan/clamd.ts";
import { eicar, EICAR_SIGNATURE, fakeClamd, type FakeClamd } from "../scan/fake-clamd.ts";
import { scanning, type Scanning } from "../scan/scanning.ts";

/**
 * Import jobs through the API (M4 PR 2; docs/design/m4-import.md, "Jobs"; decision 0061): uploading in pieces,
 * reading, the preview and its choices, writing pages, bodies, databases, rows and attachments with the member's own
 * access, and what happens when access goes, the job is cancelled, or the server stops between batches.
 */

const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
const QUOTA = 64 * 1024;
let root: string;
let files: DiskFiles;
let raw: RawFiles;
let runner: ImportRunner;
let app: FastifyInstance;
/** The same API without a runner: tests that run jobs by hand use it, so nothing runs them in the background. */
let manual: FastifyInstance;
let bare: FastifyInstance;
const logged: unknown[] = [];
let wsN = 0;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-imports-"));
  files = new DiskFiles(root);
  raw = new RawFiles(join(root, "imports"));
  runner = new ImportRunner({ pool, raw, files, quotaBytes: QUOTA, host: inlineHost, log: (_m, e) => logged.push(e) });
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, files, attachmentLimits: { maxBytes: 16 * 1024, quotaBytes: QUOTA }, imports: { raw, runner } });
  manual = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, files, attachmentLimits: { maxBytes: 16 * 1024, quotaBytes: QUOTA }, imports: { raw, runner: null } });
  bare = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail });
});
afterAll(async () => {
  await runner.stop();
  await app.close();
  await manual.close();
  await bare.close();
  await db.drop();
  await rm(root, { recursive: true, force: true });
});

type Call = (method: string, url: string, payload?: Buffer | object, headers?: Record<string, string>) => Promise<LightMyRequestResponse>;
type Browser = { call: Call; userId: string; workspace: string };
let count = 0;
async function signedIn(role: "owner" | "admin" | "member" | "guest", workspace: string, to: FastifyInstance = app): Promise<Browser> {
  const n = ++count;
  const email = `import${n}@example.test`;
  const jar = new Map<string, string>();
  const call: Call = async (method, url, payload, headers = {}) => {
    const all: Record<string, string> = { "x-real-ip": `10.9.${Math.floor(n / 250)}.${n % 250}`, origin: ORIGIN, "x-workspace-id": workspace, ...headers };
    if (jar.size > 0) all["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await to.inject({ method: method as "POST", url, headers: all, ...(payload === undefined ? {} : { payload }) });
    const set = res.headers["set-cookie"];
    for (const line of set === undefined ? [] : Array.isArray(set) ? set : [set]) {
      const pair = line.split(";")[0]!;
      const [name, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
      if (value === "") jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
  const { secret } = await createInvite(pool, workspace, { role: role === "guest" ? "member" : role });
  expect((await call("POST", "/api/invites/start", { invite: secret })).statusCode).toBe(200);
  expect((await call("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" })).statusCode).toBe(200);
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  expect((await call("POST", "/api/auth/sign-in/email-otp", { email, otp: code })).statusCode).toBe(200);
  expect((await call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Importer ${n}` })).statusCode).toBe(200);
  const userId = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  if (role === "guest") await pool.query("UPDATE app.workspace_member SET role = 'guest' WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]);
  return { call, userId, workspace };
}

/** A fresh workspace with an owner and a member in it, signed in to `to`. */
async function workspace(to: FastifyInstance = app): Promise<{ id: string; owner: Browser; member: Browser }> {
  const id = `w_import_${++wsN}`;
  await ensureWorkspace(pool, id, `Imports ${wsN}`);
  return { id, owner: await signedIn("owner", id, to), member: await signedIn("member", id, to) };
}

type Upload = { path: string; bytes: Uint8Array | string };
const bytesOf = (u: Upload) => (typeof u.bytes === "string" ? Buffer.from(u.bytes) : Buffer.from(u.bytes));
const json = <T = Record<string, unknown>>(res: LightMyRequestResponse): T => res.json() as T;
const piece = (b: Browser, id: string, path: string, offset: number, size: number, body: Buffer, type = "application/octet-stream") =>
  b.call("PUT", `/api/imports/${id}/files?path=${encodeURIComponent(path)}&offset=${offset}&size=${size}`, body, { "content-type": type });

/** Makes a job and uploads every file in pieces of `pieceBytes`. */
async function uploaded(b: Browser, uploads: Upload[], options: { destination?: string; parentId?: string; sourceKey?: string; pieceBytes?: number } = {}): Promise<string> {
  const made = await b.call("POST", "/api/imports", { destination: options.destination ?? "top", sourceKey: options.sourceKey ?? `export ${++count}`, ...(options.parentId ? { parentId: options.parentId } : {}) });
  expect(made.statusCode, made.body).toBe(201);
  const id = json<{ id: string }>(made).id;
  for (const u of uploads) {
    const all = bytesOf(u);
    const step = options.pieceBytes ?? all.length;
    for (let at = 0; at < all.length || at === 0; at += Math.max(1, step)) {
      const res = await piece(b, id, u.path, at, all.length, all.subarray(at, at + step));
      expect(res.statusCode, res.body).toBe(200);
      if (all.length === 0) break;
    }
  }
  return id;
}

/** Uploads, reads, and returns the job once it's ready. */
async function ready(b: Browser, uploads: Upload[], options: Parameters<typeof uploaded>[2] = {}): Promise<{ id: string; view: Record<string, any> }> {
  const id = await uploaded(b, uploads, options);
  expect((await b.call("POST", `/api/imports/${id}/read`, {})).statusCode).toBe(200);
  await runner.kick();
  const view = json(await b.call("GET", `/api/imports/${id}`));
  expect(view["state"], JSON.stringify(view["problem"])).toBe("ready");
  return { id, view };
}

/** All the way through: upload, read, start with `databases` choices, and write. */
async function imported(b: Browser, uploads: Upload[], options: Parameters<typeof uploaded>[2] & { databases?: object } = {}): Promise<Record<string, any>> {
  const { id } = await ready(b, uploads, options);
  const started = await b.call("POST", `/api/imports/${id}/start`, options.databases === undefined ? {} : { databases: options.databases });
  expect(started.statusCode, started.body).toBe(200);
  await runner.kick();
  return json(await b.call("GET", `/api/imports/${id}`));
}

const pagesOf = async (workspaceId: string) =>
  (
    await pool.query<{ id: string; parent_id: string | null; title: string; kind: string; scope: string; owner_id: string | null; sort_key: string; created_by: string | null }>(
      "SELECT id, parent_id, title, kind, scope, owner_id, sort_key, created_by FROM app.page WHERE workspace_id = $1 ORDER BY sort_key COLLATE \"C\", id",
      [workspaceId],
    )
  ).rows;
const bodyOf = async (pageId: string) => {
  const found = await pool.query<{ snapshot: Uint8Array }>("SELECT snapshot FROM page_bodies.page_body WHERE page_id = $1", [pageId]);
  return found.rows[0] === undefined ? null : (yDocToDoc(decodeDoc(found.rows[0].snapshot)).toJSON() as { content: Array<Record<string, any>> });
};
const nodes = (n: Record<string, any>): Record<string, any>[] => [n, ...((n["content"] as Record<string, any>[] | undefined) ?? []).flatMap(nodes)];

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 9, 9]);
const EXPORT: Upload[] = [
  { path: "Team/index.md", bytes: "# Team\n\nSee [the plan](plan.md).\n\n![logo](logo.png)" },
  { path: "Team/plan.md", bytes: "---\nowner: Ada\n---\n# Plan\n\n- ship it" },
  { path: "Team/logo.png", bytes: PNG },
  { path: "Team/people.csv", bytes: "Name,Age,Active\nAda,36,true\nGrace,45,false\n" },
  { path: "Welcome.md", bytes: "# Welcome" },
];

describe("positive", () => {
  it("imports pages, links, an image and a table into the workspace, as the member, and deletes the upload", async () => {
    const w = await workspace();
    const result = await imported(w.member, EXPORT, { pieceBytes: 7 });
    expect(result["state"], JSON.stringify(result["problem"])).toBe("done");
    expect(result["result"]["counts"]).toEqual({ pages: 3, databases: 1, rows: 2, attachments: 1 });
    expect(result["progress"]).toEqual({ batches: 3, done: 3 });
    const pages = await pagesOf(w.id);
    const team = pages.find((p) => p.title === "Team")!;
    const plan = pages.find((p) => p.title === "Plan")!;
    const people = pages.find((p) => p.title === "people")!;
    expect(team).toMatchObject({ parent_id: null, kind: "page", scope: "workspace", created_by: w.member.userId });
    expect(plan.parent_id).toBe(team.id);
    expect(people).toMatchObject({ parent_id: team.id, kind: "database" });
    // The index page's body links to the plan by its new id, and shows the stored image.
    const body = (await bodyOf(team.id))!;
    const link = nodes(body).find((n) => n["type"] === "mention" || n["type"] === "pageLink")!;
    expect(link["attrs"]["targetId"] ?? link["attrs"]["pageId"]).toBe(plan.id);
    const image = nodes(body).find((n) => n["type"] === "image")!;
    const attachment = await w.member.call("GET", `/api/attachments/${image["attrs"]["attachmentId"]}`);
    expect(attachment.statusCode).toBe(200);
    expect(attachment.rawPayload.equals(Buffer.from(PNG))).toBe(true);
    expect(attachment.headers["content-type"]).toBe("image/png");
    expect(attachment.headers["content-disposition"]).toContain(`filename="logo.png"`);
    // Front matter became a table at the top of its page.
    expect((await bodyOf(plan.id))!.content[0]!["type"]).toBe("table");
    // Rows, their titles, and typed cells.
    const rows = pages.filter((p) => p.parent_id === people.id);
    expect(rows.map((r) => r.title)).toEqual(["Ada", "Grace"]);
    const cells = await pool.query<{ cells: Record<string, unknown> }>("SELECT cells FROM app.row_values WHERE database_id = $1 ORDER BY id", [people.id]);
    expect(cells.rows.flatMap((r) => Object.values(r.cells)).map(String).sort()).toEqual(["36", "45", "false", "true"]);
    // What re-imports will need, and nothing of the upload left.
    const items = await pool.query("SELECT path, kind FROM app.import_item WHERE workspace_id = $1 ORDER BY path", [w.id]);
    expect(items.rows).toEqual([
      { path: "Team/index.md", kind: "page" },
      { path: "Team/people.csv", kind: "database" },
      { path: "Team/plan.md", kind: "page" },
      { path: "Welcome.md", kind: "page" },
    ]);
    expect(await readdir(raw.root).catch(() => [])).not.toContain(result["id"]);
    // Nor of the names and cells it showed before it started, which would outlive the pages (decision 0164).
    expect(result["preview"]).toBeNull();
  });

  it("imports into the member's Private section, where nobody else sees it", async () => {
    const w = await workspace();
    expect((await imported(w.member, [{ path: "secret.md", bytes: "# Secret" }], { destination: "private" }))["state"]).toBe("done");
    const page = (await pagesOf(w.id)).find((p) => p.title === "Secret")!;
    expect(page).toMatchObject({ scope: "private", owner_id: w.member.userId });
    expect(await loadPageAccess(pool, w.owner.userId, page.id)).toBe("none");
  });

  it("imports under a page, after the pages already there", async () => {
    const w = await workspace();
    const parent = (await imported(w.member, [{ path: "Home.md", bytes: "# Home" }]))["state"];
    expect(parent).toBe("done");
    const home = (await pagesOf(w.id)).find((p) => p.title === "Home")!;
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key) VALUES ('p_existing_child', $1, $2, 'Existing', 'zz')", [w.id, home.id]);
    expect((await imported(w.member, [{ path: "Child.md", bytes: "# Child" }], { destination: "page", parentId: home.id }))["state"]).toBe("done");
    const child = (await pagesOf(w.id)).find((p) => p.title === "Child")!;
    expect(child.parent_id).toBe(home.id);
    expect(child.sort_key > "zz").toBe(true);
  });

  it("reads a ZIP, with its one top folder taken off", async () => {
    const w = await workspace();
    const zip = writeZip([
      { name: "export/a.md", data: "# A" },
      { name: "export/b.csv", data: "x\n1\n" },
    ]);
    const { view } = await ready(w.member, [{ path: "export.zip", bytes: zip }]);
    expect(view["preview"]["counts"]).toEqual({ pages: 1, databases: 1, attachments: 0 });
    expect(view["preview"]["databases"][0]).toMatchObject({ path: "b.csv", rows: 1, refused: null, choice: { title: null, columns: ["inferred"] } });
  });

  it("shows owners every import and members their own, and lets an owner cancel a member's", async () => {
    const w = await workspace();
    const id = await uploaded(w.member, [{ path: "a.md", bytes: "a" }]);
    const other = await signedIn("member", w.id);
    expect(json<{ imports: unknown[] }>(await other.call("GET", "/api/imports")).imports).toEqual([]);
    expect((await other.call("GET", `/api/imports/${id}`)).statusCode).toBe(404);
    expect(json<{ imports: { id: string }[] }>(await w.owner.call("GET", "/api/imports")).imports.map((j) => j.id)).toEqual([id]);
    const cancelled = await w.owner.call("POST", `/api/imports/${id}/cancel`, {});
    expect(cancelled.statusCode).toBe(200);
    expect(json(cancelled)).toMatchObject({ state: "cancelled", problem: expect.stringContaining("an owner or admin") });
    expect(await readdir(raw.root).catch(() => [])).not.toContain(id);
  });

  it("offers readings that fit every cell, with samples, and writes the one the member chooses", async () => {
    const w = await workspace();
    const { id, view } = await ready(w.member, [{ path: "money.csv", bytes: 'Item,Price,Paid\nTea,"1.234,50 €",25/12/2024\nCake,n/a,01/02/2024\nJam,"2,00 €",\n' }]);
    const db = view["preview"]["databases"][0] as { id: string; columns: { index: number; type: string; readings: string[]; samples: string[] }[] };
    expect(db.columns.map((c) => [c.type, c.readings])).toEqual([
      ["text", []],
      ["text", ["number-comma"]],
      // 25/12 can't be month first.
      ["text", ["date-dmy"]],
    ]);
    expect(db.columns[1]!.samples).toEqual(["1.234,50 €", "n/a", "2,00 €"]);
    expect(view["preview"]["check"]["summary"]["databases"]).toHaveLength(1);
    expect(view["mine"]).toBe(true);
    const start = (columns: object) => w.member.call("POST", `/api/imports/${id}/start`, { databases: { [db.id]: { columns } } });
    // A reading the column's cells don't all fit isn't offered, so it's refused.
    const refused = await start({ 1: "number" });
    expect(refused.statusCode).toBe(400);
    expect(json(refused)["error"]).toBe("money: Price can be text, number-comma");
    expect((await start({ 1: "number-comma", 2: "date-dmy" })).statusCode).toBe(200);
    await runner.kick();
    const done = json<{ state: string; result: { top: { id: string; title: string; kind: string }[] } }>(await w.member.call("GET", `/api/imports/${id}`));
    expect(done.state).toBe("done");
    const database = (await pagesOf(w.id)).find((p) => p.kind === "database")!;
    expect(done.result.top).toEqual([{ id: database.id, title: "money", kind: "database" }]);
    const props = await pool.query<{ property: { id: string; name: string; type: string } }>("SELECT property FROM app.database_property WHERE database_id = $1 ORDER BY position", [database.id]);
    expect(props.rows.map((r) => [r.property.name, r.property.type])).toEqual([
      ["Price", "number"],
      ["Paid", "date"],
    ]);
    const [price, paid] = props.rows.map((r) => r.property.id);
    const cells = await pool.query<{ title: string; cells: Record<string, unknown> }>("SELECT p.title, v.cells FROM app.row_values v JOIN app.page p ON p.id = v.id WHERE v.database_id = $1 ORDER BY p.sort_key", [database.id]);
    expect(cells.rows.map((r) => [r.title, r.cells[price!] ?? null, r.cells[paid!] ?? null])).toEqual([
      ["Tea", 1234.5, "2024-12-25"],
      ["Cake", null, "2024-02-01"],
      ["Jam", 2, null],
    ]);
  });

  it("tells an owner looking at a member's import that it isn't theirs", async () => {
    const w = await workspace();
    const id = await uploaded(w.member, [{ path: "a.md", bytes: "a" }]);
    expect(json(await w.owner.call("GET", `/api/imports/${id}`))["mine"]).toBe(false);
    expect(json<{ imports: { mine: boolean }[] }>(await w.owner.call("GET", "/api/imports")).imports.map((j) => j.mine)).toEqual([false]);
    expect(json<{ imports: { mine: boolean }[] }>(await w.member.call("GET", "/api/imports")).imports.map((j) => j.mine)).toEqual([true]);
  });

  it("writes a column as text and another as the title when the member chooses so", async () => {
    const w = await workspace();
    const { id, view } = await ready(w.member, [{ path: "scores.csv", bytes: "Name,Score\nAda,7.50\nGrace,42\n" }]);
    const db = view["preview"]["databases"][0] as { id: string; columns: { index: number; type: string }[] };
    expect(db.columns.map((c) => c.type)).toEqual(["text", "number"]);
    expect((await w.member.call("POST", `/api/imports/${id}/start`, { databases: { [db.id]: { title: 1, columns: { 1: "text", 0: "text" } } } })).statusCode).toBe(200);
    await runner.kick();
    const pages = await pagesOf(w.id);
    const database = pages.find((p) => p.kind === "database")!;
    // As text, the score keeps its spelling; as a number it would have been 7.5.
    expect(pages.filter((p) => p.parent_id === database.id).map((p) => p.title)).toEqual(["7.50", "42"]);
    const props = await pool.query<{ property: { name: string; type: string } }>("SELECT property FROM app.database_property WHERE database_id = $1", [database.id]);
    expect(props.rows.map((r) => r.property)).toEqual([expect.objectContaining({ name: "Name", type: "text" })]);
  });

  it("starts the runner, which takes up jobs left reading, and stops it", async () => {
    const w = await workspace(manual);
    const id = await uploaded(w.member, [{ path: "a.md", bytes: "a" }]);
    await w.member.call("POST", `/api/imports/${id}/read`, {});
    const started = new ImportRunner({ pool, raw, files, quotaBytes: QUOTA, host: inlineHost });
    started.start();
    await started.kick();
    await started.stop();
    expect((await loadJob(pool, id))!.state).toBe("ready");
  });

  it("reads with the Node importer's own worker pool, as the server runs it", async () => {
    const w = await workspace(manual);
    const real = new ImportRunner({ pool, raw, files, quotaBytes: QUOTA });
    const id = await uploaded(w.member, [{ path: "real.md", bytes: "# Real\n\n| a | b |\n|---|---|\n| 1 | 2 |" }]);
    await w.member.call("POST", `/api/imports/${id}/read`, {});
    await real.kick();
    await real.stop();
    expect(json<{ state: string; preview: { counts: unknown } }>(await w.member.call("GET", `/api/imports/${id}`))).toMatchObject({ state: "ready", preview: { counts: { pages: 1 } } });
  });
});

describe("negative", () => {
  it("won't read or cancel a job for a request with no JSON body, as a cross-site form or bare fetch sends (M7 PR 6)", async () => {
    const w = await workspace();
    const id = await uploaded(w.member, [{ path: "a.md", bytes: "a" }]);
    for (const action of ["read", "cancel"]) {
      expect((await w.member.call("POST", `/api/imports/${id}/${action}`)).statusCode).toBe(400);
      const form = await w.member.call("POST", `/api/imports/${id}/${action}`, Buffer.from("x=1"), { "content-type": "application/x-www-form-urlencoded" });
      expect([400, 415]).toContain(form.statusCode);
      expect((await w.member.call("POST", `/api/imports/${id}/${action}`, { extra: 1 })).statusCode).toBe(400);
    }
    expect(json(await w.member.call("GET", `/api/imports/${id}`))).toMatchObject({ state: "uploading" });
  });

  it("lets only members import, into places they can add pages", async () => {
    const w = await workspace();
    const guest = await signedIn("guest", w.id);
    expect((await guest.call("POST", "/api/imports", { destination: "top", sourceKey: "x" })).statusCode).toBe(403);
    expect((await guest.call("GET", "/api/imports")).statusCode).toBe(403);
    const other = await workspace();
    expect((await w.member.call("POST", "/api/imports", { destination: "top", sourceKey: "x" }, { "x-workspace-id": other.id })).statusCode).toBe(404);
    // A page they can only view, one in another workspace, a database, and a destination that doesn't match.
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, scope, owner_id) VALUES ('p_owners_private', $1, 'Mine', 'a', 'private', $2)", [w.id, w.owner.userId]);
    expect((await w.member.call("POST", "/api/imports", { destination: "page", parentId: "p_owners_private", sourceKey: "x" })).statusCode).toBe(404);
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key) VALUES ('p_viewonly', $1, 'Shared', 'b')", [other.id]);
    expect((await w.member.call("POST", "/api/imports", { destination: "page", parentId: "p_viewonly", sourceKey: "x" })).statusCode).toBe(404);
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, kind) VALUES ('p_a_database', $1, 'DB', 'c', 'database')", [w.id]);
    expect((await w.member.call("POST", "/api/imports", { destination: "page", parentId: "p_a_database", sourceKey: "x" })).statusCode).toBe(400);
    expect((await w.member.call("POST", "/api/imports", { destination: "top", parentId: "p_a_database", sourceKey: "x" })).statusCode).toBe(400);
    expect((await w.member.call("POST", "/api/imports", { destination: "top", sourceKey: "   " })).statusCode).toBe(400);
    expect((await w.member.call("POST", "/api/imports", { destination: "elsewhere", sourceKey: "x" })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/api/imports", payload: { destination: "top", sourceKey: "x" } })).statusCode).toBe(401);
  });

  it("refuses a second open import in the workspace", async () => {
    const w = await workspace();
    await uploaded(w.member, [{ path: "a.md", bytes: "a" }], { sourceKey: "First" });
    expect((await w.owner.call("POST", "/api/imports", { destination: "top", sourceKey: "Other" })).statusCode).toBe(409);
    // An export imported before may be imported again (decision 0063).
    const done = await workspace();
    expect((await imported(done.member, [{ path: "a.md", bytes: "a" }], { sourceKey: "Same" }))["state"]).toBe("done");
    expect((await done.member.call("POST", "/api/imports", { destination: "top", sourceKey: " Same " })).statusCode).toBe(201);
  });

  it("refuses pieces out of order, too large, past the quota, or not as bytes", async () => {
    const w = await workspace();
    const id = await uploaded(w.member, []);
    expect((await piece(w.member, id, "a.md", 0, 10, Buffer.from("abc"))).statusCode).toBe(200);
    const early = await piece(w.member, id, "a.md", 5, 10, Buffer.from("x"));
    expect(early.statusCode).toBe(409);
    expect(json(early)["received"]).toBe(3);
    expect((await piece(w.member, id, "a.md", 3, 10, Buffer.alloc(20))).statusCode).toBe(413);
    expect((await piece(w.member, id, "a.md", 3, 99, Buffer.from("x"))).statusCode).toBe(409);
    expect((await piece(w.member, id, "big.bin", 0, QUOTA + 1, Buffer.from("x"))).statusCode).toBe(413);
    expect((await piece(w.member, id, "a.md", 3, 10, Buffer.from("{}"), "application/json")).statusCode).toBe(415);
    expect((await w.member.call("PUT", `/api/imports/${id}/files?path=a.md&offset=-1&size=10`, Buffer.from("x"), { "content-type": "application/octet-stream" })).statusCode).toBe(400);
    expect((await piece(w.member, id, "a.md", 11, 10, Buffer.from("x"))).statusCode).toBe(400);
    expect((await piece(w.owner, id, "a.md", 3, 10, Buffer.from("x"))).statusCode).toBe(403);
    expect((await piece(w.member, "j_nonexistent000000000", "a.md", 0, 1, Buffer.from("x"))).statusCode).toBe(404);
    expect((await piece(w.member, "../../etc", "a.md", 0, 1, Buffer.from("x"))).statusCode).toBe(404);
    expect(MAX_PIECE_BYTES).toBe(8 * 1024 * 1024);
  });

  it("reads only a whole upload, and starts only a read one with choices that fit", async () => {
    const w = await workspace();
    const empty = await uploaded(w.member, []);
    expect((await w.member.call("POST", `/api/imports/${empty}/read`, {})).statusCode).toBe(400);
    expect((await w.member.call("POST", `/api/imports/${empty}/start`, {})).statusCode).toBe(409);
    await piece(w.member, empty, "a.csv", 0, 20, Buffer.from("Name,Age\n"));
    expect((await w.member.call("POST", `/api/imports/${empty}/read`, {})).statusCode).toBe(409);
    await w.member.call("POST", `/api/imports/${empty}/cancel`, {});
    const { id, view } = await ready(w.member, [{ path: "t.csv", bytes: "Name,Age\nAda,36\n" }]);
    const db = view["preview"]["databases"][0]["id"] as string;
    const start = (databases: object) => w.member.call("POST", `/api/imports/${id}/start`, { databases });
    expect((await start({ nope: {} })).statusCode).toBe(400);
    expect((await start({ [db]: { columns: { 1: "date" } } })).statusCode).toBe(400);
    expect((await start({ [db]: { columns: { 9: "text" } } })).statusCode).toBe(400);
    expect((await start({ [db]: { title: 7 } })).statusCode).toBe(400);
    expect((await start({ [db]: { title: "Name" } })).statusCode).toBe(400);
    expect((await start({ [db]: { columns: [] } })).statusCode).toBe(400);
    expect((await start({ [db]: "all" })).statusCode).toBe(400);
    expect((await w.owner.call("POST", `/api/imports/${id}/start`, {})).statusCode).toBe(403);
    expect((await w.member.call("POST", `/api/imports/${id}/read`, {})).statusCode).toBe(409);
    expect(json(await w.member.call("GET", `/api/imports/${id}`))["state"]).toBe("ready");
  });

  it("stops at the next batch when the member loses access, keeping what was written", async () => {
    const w = await workspace(manual);
    const { id } = await ready(w.member, EXPORT);
    expect((await w.member.call("POST", `/api/imports/${id}/start`, {})).statusCode).toBe(200);
    const job = (await loadJob(pool, id))!;
    let batches = 0;
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, stopping: () => batches++ >= 1 }, job);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [w.id, w.member.userId]);
    await runner.kick();
    const after = (await loadJob(pool, id))!;
    expect(after.state).toBe("failed");
    expect(after.problem).toMatch(/no longer add pages.*1 of 3 parts were written/);
    expect((await pagesOf(w.id)).map((p) => p.title).sort()).toEqual(["Plan", "Team", "Welcome"]);
    expect(await readdir(raw.root).catch(() => [])).not.toContain(id);
    // The owner still sees it, with why.
    expect(json(await w.owner.call("GET", `/api/imports/${id}`))["problem"]).toMatch(/no longer add pages/);
  });

  it("stops at the next batch when cancelled, and can't be cancelled twice", async () => {
    const w = await workspace(manual);
    const { id } = await ready(w.member, EXPORT);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    let batches = 0;
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, stopping: () => batches++ >= 1 }, (await loadJob(pool, id))!);
    expect(json(await w.member.call("POST", `/api/imports/${id}/cancel`, {}))["problem"]).toMatch(/the member who started it/);
    await runner.kick();
    expect((await pagesOf(w.id)).some((p) => p.kind === "database")).toBe(false);
    expect((await w.member.call("POST", `/api/imports/${id}/cancel`, {})).statusCode).toBe(409);
    expect((await loadJob(pool, id))!.state).toBe("cancelled");
  });

  it("stops a job cancelled while it is being written, before its next batch commits", async () => {
    const w = await workspace(manual);
    const { id } = await ready(w.member, EXPORT);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    let batches = 0;
    // The cancel lands between the first batch and the second, while this server still runs the job.
    const renew = async () => {
      if (batches++ === 1) expect((await w.owner.call("POST", `/api/imports/${id}/cancel`, {})).statusCode).toBe(200);
    };
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, renew }, (await loadJob(pool, id))!);
    expect((await loadJob(pool, id))!).toMatchObject({ state: "cancelled", cursor: 1 });
    expect((await pagesOf(w.id)).some((p) => p.kind === "database")).toBe(false);
  });

  it.each([
    ["Team", "failed", ["Welcome"]],
    ["people", "failed", ["Plan", "Team", "Welcome"]],
    // Nothing still to write goes in it.
    ["Plan", "done", ["Ada", "Grace", "Team", "Welcome", "people"]],
  ])("ends, and keeps what's left, when “%s”, which it made, is deleted for good while it writes: %s", async (title, state, left) => {
    const w = await workspace(manual);
    const { id } = await ready(w.member, EXPORT);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    let gone: Awaited<ReturnType<typeof pagesOf>>[number] | undefined;
    const renew = async () => {
      if (gone !== undefined) return;
      const made = (await pagesOf(w.id)).find((p) => p.title === title);
      if (made === undefined) return;
      gone = made;
      await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [made.id]);
      const { mark } = json(await w.owner.call("POST", "/api/trash/look", { page: made.id }));
      expect(json(await w.owner.call("POST", "/api/trash/delete", { page: made.id, mark }))["deleted"]).toBeGreaterThan(0);
    };
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, renew }, (await loadJob(pool, id))!);
    expect(gone).toBeDefined();
    const problem = state === "done" ? null : expect.stringMatching(/^You can no longer add pages where this import was going\. \d of 3 parts were written and are kept\.$/);
    expect(await loadJob(pool, id)).toMatchObject({ state, problem });
    expect((await pagesOf(w.id)).map((p) => p.title).sort()).toEqual(left);
  });

  it("finishes a table whose first rows an older server wrote, with ids made the way it did, and updates both kinds later", async () => {
    const w = await workspace(manual);
    const count = BATCH_OPS;
    const csv = (value: (n: number) => number): Upload[] => [{ path: "t.csv", bytes: `Name,N\n${Array.from({ length: count }, (_, n) => `r${n},${value(n)}`).join("\n")}\n` }];
    const key = { sourceKey: "older server" };
    const { id } = await ready(w.member, csv((n) => n), key);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    const rows = async () =>
      (
        await pool.query<{ id: string; title: string; cells: Record<string, unknown> }>(
          "SELECT p.id, p.title, v.cells FROM app.page p JOIN app.row_values v ON v.id = p.id WHERE p.workspace_id = $1 ORDER BY p.sort_key COLLATE \"C\"",
          [w.id],
        )
      ).rows;
    let batches = 0;
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, stopping: () => batches++ >= 2 }, (await loadJob(pool, id))!);
    const early = await rows();
    expect(early).toHaveLength(BATCH_OPS / 2);
    // What the older server would have left: the same rows under ids that were hashes alone.
    for (const row of early) {
      const old = pageIdFor(id, `older:${row.id}`);
      await pool.query("INSERT INTO app.page SELECT (jsonb_populate_record(p, jsonb_build_object('id', $2::text))).* FROM app.page p WHERE id = $1", [row.id, old]);
      await pool.query("INSERT INTO app.row_values SELECT (jsonb_populate_record(v, jsonb_build_object('id', $2::text))).* FROM app.row_values v WHERE id = $1", [row.id, old]);
      await pool.query("UPDATE app.import_row SET page_id = $2 WHERE page_id = $1", [row.id, old]);
      await pool.query("DELETE FROM app.page WHERE id = $1", [row.id]);
    }
    await runner.kick();
    expect(await loadJob(pool, id)).toMatchObject({ state: "done" });
    const all = await rows();
    expect(all.map((r) => r.title)).toEqual(Array.from({ length: count }, (_, n) => `r${n}`));
    expect(all.map((r) => Object.values(r.cells))).toEqual(Array.from({ length: count }, (_, n) => [n]));
    // The same export again with every number changed: each row is found again and changed, and none is made.
    const next = await ready(w.member, csv((n) => n + 1), key);
    await w.member.call("POST", `/api/imports/${next.id}/start`, {});
    await runner.kick();
    expect(await loadJob(pool, next.id)).toMatchObject({ state: "done" });
    const after = await rows();
    expect(after.map((r) => r.id)).toEqual(all.map((r) => r.id));
    expect(after.map((r) => Object.values(r.cells))).toEqual(Array.from({ length: count }, (_, n) => [n + 1]));
  });

  it.each([
    ["another workspace", "other", 1, 0],
    ["this workspace, in the first rows", "own", 1, 0],
    ["this workspace, in later rows", "own", BATCH_OPS / 2, BATCH_OPS / 2],
  ])("never writes over a page that has a row's id already: %s", async (_where, whose, place, kept) => {
    const other = await workspace(manual);
    const w = await workspace(manual);
    const holder = whose === "other" ? other.id : w.id;
    const { id } = await ready(w.member, [{ path: "t.csv", bytes: `Name,N\n${Array.from({ length: BATCH_OPS / 2 + 1 }, (_, n) => `r${n},${n}`).join("\n")}\n` }]);
    const bundle = JSON.parse(await readFile(join(raw.root, id, "bundle.json"), "utf8")) as { databases: Array<{ id: string }> };
    const taken = rowIdFor(id, bundle.databases[0]!.id, place);
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, scope, kind, title, sort_key) VALUES ($1, $2, NULL, 'workspace', 'page', 'Theirs', 'a0')", [taken, holder]);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    await runner.kick();
    expect((await loadJob(pool, id))!.state).toBe("failed");
    expect((await pagesOf(holder)).filter((p) => p.id === taken).map((p) => [p.title, p.kind])).toEqual([["Theirs", "page"]]);
    expect((await pool.query("SELECT 1 FROM app.row_values WHERE id = $1", [taken])).rowCount).toBe(0);
    // The rows written before it are kept; of the batch it was in, none.
    expect((await pagesOf(w.id)).filter((p) => p.kind === "row")).toHaveLength(kept);
  });

  it("doesn't let a server with an old view of the job write a batch again, or skip the next", async () => {
    const w = await workspace(manual);
    const { id } = await ready(w.member, EXPORT);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    const stale = (await loadJob(pool, id))!;
    let batches = 0;
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, stopping: () => batches++ >= 1 }, stale);
    // Another server, still holding the job as it was at cursor 0, tries batch 0 again.
    let again = 0;
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, stopping: () => again++ >= 1 }, stale);
    expect((await loadJob(pool, id))!.cursor).toBe(1);
    await runner.kick();
    expect((await loadJob(pool, id))!.state).toBe("done");
    expect((await pagesOf(w.id)).filter((p) => p.kind === "row").map((p) => p.title)).toEqual(["Ada", "Grace"]);
  });

  it("fails a job the server can't run, telling the member it wasn't them", async () => {
    const w = await workspace(manual);
    const { id } = await ready(w.member, [{ path: "a.md", bytes: "a" }]);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    await rm(join(raw.root, id, "bundle.json"));
    const before = logged.length;
    await runner.kick();
    expect((await loadJob(pool, id))!).toMatchObject({ state: "failed", problem: SERVER_PROBLEM });
    expect(logged.length).toBe(before + 1);
  });

  it("lists an attachment that went missing or can't be read, and a page the gate refuses, and still finishes", async () => {
    const w = await workspace(manual);
    const { id } = await ready(w.member, [
      { path: "a.md", bytes: "# A\n\n![one](one.png)\n\n![two](two.png)" },
      { path: "one.png", bytes: PNG },
      { path: "two.png", bytes: PNG },
      { path: "b.md", bytes: "# B\n\nfirst\n\nsecond" },
    ]);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    const bundle = await raw.loadBundle(id);
    // One attachment's path no longer matches a file, another's bytes are gone, and one page repeats a block id.
    bundle.attachments.find((a) => a.path === "one.png")!.path = "elsewhere/one.png";
    const b = bundle.pages.find((p) => p.title === "B")!;
    const blocks = b.doc.content!;
    blocks[2] = { ...blocks[2]!, attrs: { ...blocks[2]!.attrs, id: blocks[1]!.attrs!["id"] } };
    await raw.saveBundle(id, bundle);
    const files2 = await readdir(join(raw.root, id, "files"));
    const two = (await import("node:crypto")).createHash("sha256").update("two.png").digest("hex");
    expect(files2).toContain(two);
    await rm(join(raw.root, id, "files", two));
    await runner.kick();
    const job = (await loadJob(pool, id))!;
    expect(job.state).toBe("done");
    expect(job.result!.left).toEqual(
      expect.arrayContaining([
        { path: "elsewhere/one.png", what: "attachment", why: "it wasn't in the upload" },
        { path: "two.png", what: "attachment", why: expect.stringContaining("couldn't be read") },
        { path: "b.md", what: "page", why: expect.stringContaining("the page says so instead") },
      ]),
    );
    expect(job.result!.counts.attachments).toBe(0);
    const page = (await pagesOf(w.id)).find((p) => p.title === "B")!;
    expect(JSON.stringify(await bodyOf(page.id))).toContain("couldn't be imported as it was written");
    const item = await pool.query<{ body_hash: string }>("SELECT body_hash FROM app.import_item WHERE page_id = $1", [page.id]);
    expect(item.rows[0]!.body_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("stops a job whose member's account is gone", async () => {
    const w = await workspace(manual);
    const { id } = await ready(w.member, [{ path: "a.md", bytes: "a" }]);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    await pool.query("UPDATE app.import_job SET created_by = NULL WHERE id = $1", [id]);
    await runner.kick();
    expect((await loadJob(pool, id))!).toMatchObject({ state: "failed", problem: expect.stringMatching(/no longer add pages.*Nothing was written/) });
  });

  it("gives up on a batch whose files can't be stored, as a server problem, keeping the job for the runner to fail", async () => {
    const w = await workspace(manual);
    const { id } = await ready(w.member, [{ path: "a.md", bytes: "![x](x.png)" }, { path: "x.png", bytes: PNG }]);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    const broken = { ...files, receive: () => Promise.reject(new Error("disk full")) } as unknown as DiskFiles;
    await expect(writeJob({ pool, raw, files: broken, quotaBytes: QUOTA }, (await loadJob(pool, id))!)).rejects.toThrow("disk full");
    expect((await loadJob(pool, id))!).toMatchObject({ state: "writing", cursor: 0 });
    expect((await pagesOf(w.id)).length).toBe(0);
  });

  it("logs and carries on when it can't look for work", async () => {
    const seen: unknown[] = [];
    const down = new ImportRunner({ pool: { query: () => Promise.reject(new Error("database down")) } as never, raw, files, quotaBytes: QUOTA, log: (_m, e) => seen.push(e) });
    await down.kick();
    expect(seen).toEqual([expect.objectContaining({ message: "database down" })]);
  });

  it("answers 503 when the server keeps no files", async () => {
    const w = await workspace();
    const off = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail });
    const b = await signedIn("member", w.id, off);
    expect((await b.call("POST", "/api/imports", { destination: "top", sourceKey: "x" })).statusCode).toBe(503);
    await off.close();
  });
});

describe("edge cases", () => {
  it("doesn't offer a reading that would make what the column already is", async () => {
    const w = await workspace();
    // ISO dates already read as dates, so year-first isn't offered again; whole numbers read the same with a decimal
    // comma, which stays on offer (with 1,234 among them, the two readings differ).
    const { view } = await ready(w.member, [{ path: "plain.csv", bytes: "Name,When,Count\nA,2024-12-25,3\nB,2024-01-02,4\n" }]);
    const db = view["preview"]["databases"][0] as { columns: { type: string; readings: string[] }[] };
    expect(db.columns.map((c) => [c.type, c.readings])).toEqual([
      ["text", []],
      ["date", []],
      ["number", ["number-comma"]],
    ]);
  });

  it("stores an imported image under its type's extension when its name says otherwise (M7 PR 6d)", async () => {
    const w = await workspace();
    const result = await imported(w.member, [
      { path: "a.md", bytes: "# A\n\n![shot](shot.gif)" },
      { path: "shot.gif", bytes: PNG },
    ]);
    expect(result["state"], JSON.stringify(result["problem"])).toBe("done");
    const a = (await pagesOf(w.id)).find((p) => p.title === "A")!;
    const image = nodes((await bodyOf(a.id))!).find((n) => n["type"] === "image")!;
    const got = await w.member.call("GET", `/api/attachments/${image["attrs"]["attachmentId"]}`);
    expect(got.headers["content-type"]).toBe("image/png");
    expect(got.headers["content-disposition"]).toContain(`filename="shot.gif.png"`);
  });

  it("writes the same workspace however often the server stops between batches", async () => {
    const snapshot = async (w: string, toCommon: (id: string) => string) => {
      const pages = (await pagesOf(w)).map((p) => ({ ...p, id: toCommon(p.id), parent_id: p.parent_id === null ? null : toCommon(p.parent_id), created_by: null }));
      const bodies = await Promise.all((await pagesOf(w)).map(async (p) => JSON.stringify(await bodyOf(p.id)).replaceAll(/"(p[A-Za-z0-9_-]{22}|a_[A-Za-z0-9_-]{24})"/g, (_m, id: string) => `"${toCommon(id)}"`)));
      const cells = (await pool.query<{ id: string; cells: Record<string, unknown> }>("SELECT id, cells FROM app.row_values WHERE workspace_id = $1", [w])).rows.map((r) => ({
        id: toCommon(r.id),
        cells: Object.fromEntries(Object.entries(r.cells).map(([k, v]) => [toCommon(k), v])),
      }));
      const attachments = (await pool.query<{ content_hash: string; page_id: string }>("SELECT content_hash, page_id FROM app.attachment WHERE workspace_id = $1", [w])).rows.map((a) => ({ ...a, page_id: toCommon(a.page_id) }));
      return { pages: pages.sort((a, b) => a.id.localeCompare(b.id)), bodies: bodies.sort(), cells: cells.sort((a, b) => a.id.localeCompare(b.id)), attachments };
    };
    const runOnce = async (stops: ReadonlySet<number>) => {
      const w = await workspace(manual);
      const { id } = await ready(w.member, EXPORT, { sourceKey: "same" });
      await w.member.call("POST", `/api/imports/${id}/start`, {});
      let at = -1;
      for (;;) {
        const job = (await loadJob(pool, id))!;
        if (job.state !== "writing") break;
        // Stop before each batch named in `stops`, once, as a server going down would.
        await writeJob({ pool, raw, files, quotaBytes: QUOTA, stopping: () => (stops.has(++at) ? (stops = new Set([...stops].filter((s) => s !== at))) !== null : false) }, job);
      }
      const job = (await loadJob(pool, id))!;
      expect(job.state).toBe("done");
      // Ids differ per job: map each to its place in the plan, which is the same for the same export.
      const plan = planImport(id, await bundleFor(EXPORT), job.choices!);
      const order = new Map(plan.batches.flatMap((b) => [...b.ops.map((o) => o.id), ...b.attachments.map((a) => a.id)]).map((x, i) => [x, `#${i}`]));
      return snapshot(w.id, (x) => order.get(x) ?? x);
    };
    const straight = await runOnce(new Set());
    for (const stops of [new Set([1]), new Set([2]), new Set([0, 1, 2, 3])]) expect(await runOnce(stops)).toEqual(straight);
  });

  it("leaves out a file the server went down reading last time, and says so", async () => {
    const w = await workspace();
    const id = await uploaded(w.member, [{ path: "ok.md", bytes: "# OK" }, { path: "crash.md", bytes: "# Crash" }]);
    // The journal says the last read stopped in crash.md. Written before the read is asked for: the route starts the
    // runner itself, which may read the whole export before the test's next line.
    raw.journal(id).begin("crash.md");
    await w.member.call("POST", `/api/imports/${id}/read`, {});
    await runner.kick();
    const view = json<{ state: string; preview: { counts: { pages: number }; report: { items: { file: string; code?: string }[] } } }>(await w.member.call("GET", `/api/imports/${id}`));
    expect(view.state).toBe("ready");
    expect(view.preview.counts.pages).toBe(1);
    expect(view.preview.report.items.find((i) => i.file === "crash.md")?.code).toBe("check-stopped-here");
    expect(raw.journal(id).interrupted()).toBeNull();
  });

  it("takes empty files and Unicode paths", async () => {
    const w = await workspace();
    const result = await imported(w.member, [
      { path: "Ünïcode/日本語.md", bytes: "# 日本語 👍🏽" },
      { path: "empty.md", bytes: "" },
    ]);
    expect(result["state"]).toBe("done");
    expect((await pagesOf(w.id)).map((p) => p.title)).toEqual(expect.arrayContaining(["Ünïcode", "日本語 👍🏽"]));
  });

  it("lists an image the storage has no room for, and still finishes", async () => {
    const w = await workspace();
    const big = new Uint8Array(QUOTA - 100).fill(1);
    big.set(PNG);
    // The upload fits the quota; by the time it's written, an attachment uploaded meanwhile has taken the room.
    const { id } = await ready(w.member, [{ path: "a.md", bytes: "![x](x.png)" }, { path: "x.png", bytes: big }]);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key) VALUES ('p_quota_holder', $1, 'Q', 'a')", [w.id]);
    await pool.query(
      "INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ('a_quotaholder0000000000', $1, 'p_quota_holder', $2, $3, 'application/octet-stream', 'q')",
      [w.id, "f".repeat(64), 1000],
    );
    await runner.kick();
    const result = (await loadJob(pool, id))!;
    expect(result.state).toBe("done");
    expect(result.result!.counts.attachments).toBe(0);
    expect(result.result!.left).toEqual([{ path: "x.png", what: "attachment", why: "the workspace's storage is full" }]);
  });

  it("counts an open import's upload against attachments uploaded meanwhile", async () => {
    const w = await workspace();
    const id = await uploaded(w.member, []);
    expect((await piece(w.member, id, "big.bin", 0, QUOTA - 10, Buffer.from("x"))).statusCode).toBe(200);
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key) VALUES ('p_upload_target', $1, 'U', 'a')", [w.id]);
    const upload = await w.owner.call("POST", "/api/attachments?page=p_upload_target", Buffer.alloc(100, 3), { "content-type": "application/octet-stream" });
    expect(upload.statusCode).toBe(413);
  });

  it("takes over a job whose server's lease lapsed, and leaves one still held", async () => {
    const w = await workspace(manual);
    const id = await uploaded(w.member, [{ path: "a.md", bytes: "a" }]);
    await w.member.call("POST", `/api/imports/${id}/read`, {});
    await pool.query("UPDATE app.import_job SET lease_until = now() + make_interval(secs => $2) WHERE id = $1", [id, LEASE_S]);
    await runner.kick();
    expect((await loadJob(pool, id))!.state).toBe("reading");
    await pool.query("UPDATE app.import_job SET lease_until = now() - interval '1 second' WHERE id = $1", [id]);
    await runner.kick();
    expect((await loadJob(pool, id))!.state).toBe("ready");
  });

  it("expires week-old open imports, deletes uploads nobody owns, and old records, keeping what they made", async () => {
    const w = await workspace();
    const stale = await uploaded(w.member, [{ path: "a.md", bytes: "a" }]);
    await pool.query("UPDATE app.import_job SET updated_at = now() - interval '8 days' WHERE id = $1", [stale]);
    const done = await workspace();
    const old = (await imported(done.member, [{ path: "kept.md", bytes: "# Kept" }]))["id"] as string;
    await pool.query("UPDATE app.import_job SET finished_at = now() - interval '31 days' WHERE id = $1", [old]);
    const swept = await sweepImports(pool, raw);
    expect(swept.expired).toBeGreaterThanOrEqual(1);
    expect(swept.records).toBeGreaterThanOrEqual(1);
    expect((await loadJob(pool, stale))!).toMatchObject({ state: "cancelled", problem: expect.stringContaining("7 days") });
    expect(await loadJob(pool, old)).toBeNull();
    expect(await readdir(raw.root).catch(() => [])).not.toContain(stale);
    expect((await pool.query("SELECT 1 FROM app.import_item WHERE job_id = $1", [old])).rowCount).toBe(1);
    expect((await pagesOf(done.id)).map((p) => p.title)).toContain("Kept");
  });

  it("is not stopped by a second kick while running, and a stopped runner takes nothing", async () => {
    const w = await workspace();
    const id = await uploaded(w.member, [{ path: "a.md", bytes: "a" }]);
    await w.member.call("POST", `/api/imports/${id}/read`, {});
    await Promise.all([runner.kick(), runner.kick(), runner.kick()]);
    expect((await loadJob(pool, id))!.state).toBe("ready");
    const stopped = new ImportRunner({ pool, raw, files, quotaBytes: QUOTA, host: inlineHost });
    await stopped.stop();
    const next = await uploaded((await workspace()).member, [{ path: "b.md", bytes: "b" }]);
    await pool.query("UPDATE app.import_job SET state = 'reading' WHERE id = $1", [next]);
    await stopped.kick();
    expect((await loadJob(pool, next))!.state).toBe("reading");
    await runner.kick();
  });
});

/** The bundle a job reads from these uploads (no ZIP, no shared top folder stripped beyond the importer's rule). */
async function bundleFor(uploads: Upload[]) {
  const { importWith } = await import("@workspace/import");
  const { stripRoot } = await import("@workspace/import");
  const paths = stripRoot(uploads.map((u) => u.path));
  return importWith(
    inlineHost,
    uploads.map((u, i) => (/\.(md|csv|html?)$/i.test(paths[i]!) ? { path: paths[i]!, bytes: new Uint8Array(bytesOf(u)) } : { path: paths[i]!, size: bytesOf(u).length })),
  );
}

/**
 * Imported files are checked for malware too (M7 PR 6c): one with malware is left out, saying so; while the scanner
 * can't check files, the job waits where it is and is taken up again, and gives up after an hour without progress.
 */
let clam: FakeClamd;
let checking: Scanning;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
beforeAll(async () => {
  clam = await fakeClamd();
  checking = scanning(clamd({ host: clam.host, port: clam.port, connectMs: 500, timeoutMs: 1000 }), { log: quiet });
});
afterAll(async () => {
  await clam.close();
});
/** Makes a job look as if it first waited for the scanner `secs` seconds ago. */
const waitedFor = (id: string, secs: number) =>
  pool.query("UPDATE app.import_job SET scanner_waiting_since = now() - make_interval(secs => $2) WHERE id = $1", [id, secs]);
const scannedOf = async (workspaceId: string) =>
  (await pool.query<{ content_hash: string; verdict: string }>("SELECT content_hash, verdict FROM app.file_scan WHERE workspace_id = $1 ORDER BY content_hash", [workspaceId])).rows;
const MALWARE_BUNDLE = () => [
  { path: "a.md", bytes: "![x](x.png)\n\n[bad](bad.com)" },
  { path: "x.png", bytes: PNG },
  { path: "bad.com", bytes: new Uint8Array(eicar()) },
];

describe("positive, malware scanning (M7 PR 6c)", () => {
  it("leaves out an imported file with malware, saying so, and keeps the clean ones with their verdicts", async () => {
    clam.behaviour = { kind: "answer" };
    const w = await workspace(manual);
    const { id } = await ready(w.member, MALWARE_BUNDLE());
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    const found: Array<{ signature: string; jobId: string; workspaceId: string }> = [];
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, scanning: checking, found: (f) => found.push(f) }, (await loadJob(pool, id))!);
    const job = (await loadJob(pool, id))!;
    expect(job.state).toBe("done");
    expect(job.result!.left).toContainEqual({ path: "bad.com", what: "attachment", why: `it holds malware (${EICAR_SIGNATURE})` });
    expect(job.result!.counts.attachments).toBe(1);
    expect(found).toEqual([expect.objectContaining({ signature: EICAR_SIGNATURE, jobId: id, workspaceId: w.id })]);
    const stored = await pool.query<{ name: string }>("SELECT name FROM app.attachment WHERE workspace_id = $1", [w.id]);
    expect(stored.rows.map((r) => r.name)).toEqual(["x.png"]);
    expect((await scannedOf(w.id)).map((r) => r.verdict)).toEqual(["clean"]);
    expect(await readdir(join(root, "tmp")).catch(() => [])).toEqual([]);
  });
});

describe("negative, malware scanning (M7 PR 6c)", () => {
  it("waits where it is while the scanner can't check files, keeping nothing of the batch, and finishes once it can", async () => {
    clam.behaviour = { kind: "hang-up" };
    const w = await workspace(manual);
    const { id } = await ready(w.member, MALWARE_BUNDLE());
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    try {
      await writeJob({ pool, raw, files, quotaBytes: QUOTA, scanning: checking }, (await loadJob(pool, id))!);
    } finally {
      clam.behaviour = { kind: "answer" };
    }
    expect((await loadJob(pool, id))!).toMatchObject({ state: "writing", cursor: 0, problem: null });
    expect(await pagesOf(w.id)).toEqual([]);
    expect(await readdir(join(root, "tmp")).catch(() => [])).toEqual([]);
    clam.behaviour = { kind: "answer" };
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, scanning: checking }, (await loadJob(pool, id))!);
    expect((await loadJob(pool, id))!.state).toBe("done");
  });

  it("gives up after an hour without a batch written while the scanner is down, keeping what was written", async () => {
    clam.behaviour = { kind: "hang-up" };
    const w = await workspace(manual);
    const { id } = await ready(w.member, MALWARE_BUNDLE());
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    try {
      // The first wait starts the hour; one that began over an hour ago ends it.
      await writeJob({ pool, raw, files, quotaBytes: QUOTA, scanning: checking }, (await loadJob(pool, id))!);
      expect((await loadJob(pool, id))!.state).toBe("writing");
      await waitedFor(id, SCANNER_WAIT_MS / 1000 + 60);
      await writeJob({ pool, raw, files, quotaBytes: QUOTA, scanning: checking }, (await loadJob(pool, id))!);
    } finally {
      clam.behaviour = { kind: "answer" };
    }
    expect((await loadJob(pool, id))!).toMatchObject({ state: "failed", problem: SCANNER_GAVE_UP });
  });

  it("doesn't give up at the first wait a job that sat over an hour before it ran, and forgets the wait after a batch", async () => {
    clam.behaviour = { kind: "hang-up" };
    const w = await workspace(manual);
    const { id } = await ready(w.member, MALWARE_BUNDLE());
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    await pool.query("UPDATE app.import_job SET updated_at = now() - interval '3 hours' WHERE id = $1", [id]);
    try {
      await writeJob({ pool, raw, files, quotaBytes: QUOTA, scanning: checking }, (await loadJob(pool, id))!);
    } finally {
      clam.behaviour = { kind: "answer" };
    }
    expect((await loadJob(pool, id))!.state).toBe("writing");
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, scanning: checking }, (await loadJob(pool, id))!);
    expect((await loadJob(pool, id))!.state).toBe("done");
    expect((await pool.query("SELECT scanner_waiting_since FROM app.import_job WHERE id = $1", [id])).rows[0]).toEqual({ scanner_waiting_since: null });
  });
});

describe("edge cases, malware scanning (M7 PR 6c)", () => {
  it("waits, as for a scanner that's down, when the server is checking as many of the job's files as it may", async () => {
    clam.behaviour = { kind: "answer" };
    const busy = scanning(clamd({ host: clam.host, port: clam.port }), { log: quiet, each: 0 });
    const w = await workspace(manual);
    const { id } = await ready(w.member, MALWARE_BUNDLE());
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, scanning: busy }, (await loadJob(pool, id))!);
    expect((await loadJob(pool, id))!).toMatchObject({ state: "writing", cursor: 0 });
    expect(await readdir(join(root, "tmp")).catch(() => [])).toEqual([]);
  });

  it("waits just under the hour, and gives up just past it", async () => {
    clam.behaviour = { kind: "hang-up" };
    const w = await workspace(manual);
    const { id } = await ready(w.member, [{ path: "a.md", bytes: "![x](x.png)" }, { path: "x.png", bytes: PNG }]);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    try {
      await waitedFor(id, SCANNER_WAIT_MS / 1000 - 60);
      await writeJob({ pool, raw, files, quotaBytes: QUOTA, scanning: checking }, (await loadJob(pool, id))!);
      expect((await loadJob(pool, id))!.state).toBe("writing");
      await waitedFor(id, SCANNER_WAIT_MS / 1000 + 1);
      await writeJob({ pool, raw, files, quotaBytes: QUOTA, scanning: checking }, (await loadJob(pool, id))!);
    } finally {
      clam.behaviour = { kind: "answer" };
    }
    expect((await loadJob(pool, id))!.state).toBe("failed");
  });
});

/** The import's steps (docs/design/guided-import.md, part 3; decision 0198). */
const MONEY: Upload[] = [
  { path: "Team/index.md", bytes: "# Team\n\nSee [the plan](plan.md).\n\n![gone](lost.png)" },
  { path: "Team/plan.md", bytes: "# Plan\n\n- ship it" },
  { path: "Team/money.csv", bytes: 'Item,Price\nTea,"1.234,50 €"\nCake,n/a\n' },
];
const choices = (b: Browser, id: string, body: object) => b.call("PUT", `/api/imports/${id}/choices`, body);

describe("positive", () => {
  it("keeps the choices made so far, the last ones saved, until the import starts", async () => {
    const w = await workspace();
    const { id, view } = await ready(w.member, MONEY);
    expect(view["draft"]).toBeNull();
    const db = view["preview"]["databases"][0]["id"] as string;
    expect((await choices(w.member, id, { databases: { [db]: { columns: { 1: "number-comma" } } } })).statusCode).toBe(200);
    const saved = json(await choices(w.member, id, { databases: { [db]: { title: null, columns: { 1: "number-comma" } } } }));
    expect(saved).toEqual({ draft: { databases: { [db]: { title: null, columns: ["inferred", "number-comma"] } }, beside: [] } });
    expect(json(await w.member.call("GET", `/api/imports/${id}`))["draft"]).toEqual(saved["draft"]);
    expect((await w.member.call("POST", `/api/imports/${id}/start`, {})).statusCode).toBe(200);
    await runner.kick();
    // Starting says every choice itself: a draft isn't used behind the member's back, and isn't kept.
    const done = json(await w.member.call("GET", `/api/imports/${id}`));
    expect(done).toMatchObject({ state: "done", draft: null });
    expect((await pagesOf(w.id)).filter((p) => p.kind === "row").map((p) => p.title)).toEqual(["Tea", "Cake"]);
  });

  it("says how many pages and rows are written, then what to open and what to mend", async () => {
    const w = await workspace(manual);
    const { id } = await ready(w.member, MONEY);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    let batches = 0;
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, stopping: () => batches++ >= 1 }, (await loadJob(pool, id))!);
    expect((await loadJob(pool, id))!.result!.moved).toEqual({ pages: 2, rows: 0, ofPages: 2, ofRows: 2 });
    // Renamed while it's being written: named as it is now.
    await pool.query("UPDATE app.page SET title = 'Our team' WHERE workspace_id = $1 AND title = 'Team'", [w.id]);
    await runner.kick();
    const { result } = json(await w.member.call("GET", `/api/imports/${id}`)) as { result: Record<string, any> };
    expect(result["moved"]).toBeUndefined();
    expect(result["look"].map((p: { title: string }) => p.title)).toEqual(["Our team", "money", "Plan"]);
    expect(result["look"][0]).toMatchObject({ links: 1, changed: 1, id: (await pagesOf(w.id)).find((p) => p.title === "Our team")!.id });
    expect(result["fix"]).toMatchObject([{ count: 1, pages: [{ title: "Our team" }], more: 0 }]);
  });
});

describe("negative", () => {
  it("saves only choices that fit, of an import that's read and one's own", async () => {
    const w = await workspace();
    const early = await uploaded(w.member, MONEY);
    expect((await choices(w.member, early, {})).statusCode).toBe(409);
    await w.member.call("POST", `/api/imports/${early}/cancel`, {});
    const { id, view } = await ready(w.member, MONEY);
    const db = view["preview"]["databases"][0]["id"] as string;
    expect((await choices(w.member, id, { databases: { [db]: { title: null } } })).statusCode).toBe(200);
    const before = (await loadJob(pool, id))!.draft;
    expect(before).not.toBeNull();
    for (const bad of [{ databases: { nope: {} } }, { databases: { [db]: { columns: { 1: "number" } } } }, { databases: [] }, { beside: "all" }, { beside: ["never.md"] }]) {
      expect((await choices(w.member, id, bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    // An owner may see it and cancel it, not choose for its member.
    expect((await choices(w.owner, id, {})).statusCode).toBe(403);
    expect((await choices(await signedIn("member", w.id), id, {})).statusCode).toBe(404);
    expect((await loadJob(pool, id))!.draft).toEqual(before);
    await w.member.call("POST", `/api/imports/${id}/cancel`, {});
    expect((await choices(w.member, id, {})).statusCode).toBe(409);
    expect((await loadJob(pool, id))!.draft).toBeNull();
  });

  it("shows an owner neither the pages picked out of a member's import nor their choices", async () => {
    const w = await workspace();
    const { id, view } = await ready(w.member, MONEY, { destination: "private" });
    expect((await choices(w.member, id, { databases: { [view["preview"]["databases"][0]["id"]]: { title: null } } })).statusCode).toBe(200);
    expect(json(await w.owner.call("GET", `/api/imports/${id}`))["draft"]).toBeNull();
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    await runner.kick();
    const seen = json(await w.owner.call("GET", `/api/imports/${id}`)) as { result: Record<string, unknown> };
    expect(Object.keys(seen.result).sort()).toEqual(["counts", "left", "top", "unchanged", "updated"]);
    const listed = json<{ imports: { result: Record<string, unknown> }[] }>(await w.owner.call("GET", "/api/imports")).imports[0]!;
    expect(listed.result["look"]).toBeUndefined();
    expect((json(await w.member.call("GET", `/api/imports/${id}`)) as { result: Record<string, unknown> }).result["look"]).toHaveLength(3);
  });
});

describe("edge cases", () => {
  it("drops choices saved for an import nobody came back to", async () => {
    const w = await workspace();
    const { id, view } = await ready(w.member, MONEY);
    expect((await choices(w.member, id, { databases: { [view["preview"]["databases"][0]["id"]]: { title: null } } })).statusCode).toBe(200);
    await pool.query("UPDATE app.import_job SET created_at = now() - interval '60 days', updated_at = now() - interval '60 days' WHERE id = $1", [id]);
    await sweepImports(pool, raw);
    expect((await loadJob(pool, id))?.draft ?? null).toBeNull();
  });

  it("refuses a save that was on its way when the import started, and clears one an older server left", async () => {
    const w = await workspace(manual);
    const { id } = await ready(w.member, MONEY);
    const before = (await loadJob(pool, id))!;
    expect((await w.member.call("POST", `/api/imports/${id}/start`, {})).statusCode).toBe(200);
    await expect(saveDraft(pool, before, {})).rejects.toMatchObject({ status: 409, message: "this import is writing; its choices can't be changed now" });
    expect((await loadJob(pool, id))!.draft).toBeNull();
    await pool.query(`UPDATE app.import_job SET draft = '{"databases":{},"beside":["a.md"]}' WHERE id = $1`, [id]);
    expect(json(await w.member.call("GET", `/api/imports/${id}`))["draft"]).toBeNull();
    await sweepImports(pool, raw);
    expect((await loadJob(pool, id))!.draft).toBeNull();
    await runner.kick();
  });

  it("points at whole numbers only where a decimal comma would change them", async () => {
    const w = await workspace();
    const { view } = await ready(w.member, [{ path: "n.csv", bytes: 'Name,Count,Sum\nA,3,"1,234"\nB,4,2\n' }]);
    const columns = view["preview"]["databases"][0]["columns"] as { alike?: true; readings: string[] }[];
    expect(columns.map((c) => [c.readings, c.alike])).toEqual([[[], undefined], [["number-comma"], true], [["number", "number-comma"], undefined]]);
  });

  it("is done, without what to look at, when its files can't be read again at the end", async () => {
    const w = await workspace(manual);
    const { id } = await ready(w.member, [{ path: "a.md", bytes: "# A" }]);
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    const lines: string[] = [];
    const real = raw.loadBundle.bind(raw);
    let loads = 0;
    const failing = Object.assign(Object.create(raw) as RawFiles, {
      loadBundle: async (job: string) => {
        if (loads++ > 0) throw new Error("disk gone");
        return real(job);
      },
    });
    await writeJob({ pool, raw: failing, files, quotaBytes: QUOTA, log: (m) => lines.push(m) }, (await loadJob(pool, id))!);
    const job = (await loadJob(pool, id))!;
    expect(job.state).toBe("done");
    expect(job.result).toMatchObject({ counts: { pages: 1 }, top: [{ title: "A" }] });
    expect(job.result!.look).toBeUndefined();
    expect(lines).toEqual([expect.stringContaining("without what to look at")]);
  });
});

/** Tables start as they were read the last time the export was imported (decision 0199). */
const COSTS = 'Item,Code,Price,Paid\nTea,007,"1,234",03/04/2026\nCake,008,"2,500",05/06/2026\n';
const PLACES: Upload[] = [
  { path: "Trip/costs.csv", bytes: COSTS },
  { path: "Trip/plan.md", bytes: "# Plan\n\nGo." },
  ...["Rome", "Oslo", "Lima"].map((name) => ({ path: `Trip/Cities/${name}.md`, bytes: `---\ncountry: ${name}land\nvisited: 2026-01-02\n---\n# ${name}` })),
];
const withCosts = (bytes: string): Upload[] => [{ path: "Trip/costs.csv", bytes }, ...PLACES.slice(1)];
const tableOf = (view: Record<string, any>, name = "costs") => (view["preview"]["databases"] as Record<string, any>[]).find((d) => d["name"] === name)!;
const DEFAULTS = { title: 0, columns: ["inferred", "inferred", "inferred", "inferred"] };
/** A trial in Private pages, its rows titled by Code, a price as a number, a day-first date, and Cities left as pages. */
async function trial(b: Browser, sourceKey: string, options: { destination?: string; back?: boolean } = {}): Promise<string> {
  const { id, view } = await ready(b, PLACES, { sourceKey, destination: options.destination ?? "private" });
  const databases = { [tableOf(view)["id"]]: { title: 1, columns: { 2: "number", 3: "date-dmy" } }, [tableOf(view, "Cities")["id"]]: { as: "pages" } };
  expect((await b.call("POST", `/api/imports/${id}/start`, { databases })).statusCode).toBe(200);
  await runner.kick();
  expect((await loadJob(pool, id))!.state).toBe("done");
  if (options.back !== false) expect((await b.call("POST", `/api/imports/${id}/back`, {})).statusCode).toBe(200);
  return id;
}
const CHOSEN = { title: 1, columns: ["inferred", "inferred", "number", "date-dmy"] };

describe("positive", () => {
  it("starts a team import with what was chosen in the private one taken back, and imports by it with nothing said", async () => {
    const w = await workspace();
    const sourceKey = "Trip";
    await trial(w.member, sourceKey);
    const { id, view } = await ready(w.member, PLACES, { sourceKey });
    expect(view["preview"]["reimport"]).toBeUndefined();
    expect(tableOf(view)).toMatchObject({ choice: CHOSEN, kept: true });
    expect(tableOf(view, "Cities")).toMatchObject({ choice: { as: "pages" }, kept: true });
    expect(view["draft"]).toBeNull();
    // What an older screen, or a script, starts with when it says nothing.
    await w.member.call("POST", `/api/imports/${id}/start`, {});
    await runner.kick();
    const costs = (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1 AND title = 'costs' AND scope = 'workspace'", [w.id])).rows[0]!.id;
    const types = await pool.query<{ name: string; type: string }>("SELECT property->>'name' AS name, property->>'type' AS type FROM app.database_property WHERE database_id = $1", [costs]);
    expect(Object.fromEntries(types.rows.map((r) => [r.name, r.type]))).toMatchObject({ Item: "text", Price: "number", Paid: "date" });
    const rows = await pool.query<{ title: string }>(`SELECT title FROM app.page WHERE parent_id = $1 ORDER BY sort_key COLLATE "C"`, [costs]);
    expect(rows.rows.map((r) => r.title)).toEqual(["007", "008"]);
  });

  it("keeps the choices of a team import taken back, and of a private one that was kept", async () => {
    const w = await workspace();
    await trial(w.member, "Trip", { destination: "top" });
    expect(tableOf((await ready(w.member, PLACES, { sourceKey: "Trip" })).view)).toMatchObject({ choice: CHOSEN, kept: true });
    const x = await workspace();
    await trial(x.member, "Trip", { back: false });
    expect(tableOf((await ready(x.member, PLACES, { sourceKey: "Trip" })).view)).toMatchObject({ choice: CHOSEN, kept: true });
  });

  it("goes by the last import when two chose differently, and lets the member choose again", async () => {
    const w = await workspace();
    await trial(w.member, "Trip");
    const { id, view } = await ready(w.member, PLACES, { sourceKey: "Trip" });
    const db = tableOf(view)["id"] as string;
    const saved = json(await choices(w.member, id, { databases: { [db]: { title: null, columns: { 2: "text", 3: "date-mdy" } } } }));
    expect((saved["draft"] as Record<string, any>)["databases"][db]).toEqual({ title: null, columns: ["inferred", "inferred", "inferred", "date-mdy"] });
    await w.member.call("POST", `/api/imports/${id}/start`, { databases: { [db]: { title: null, columns: { 2: "text", 3: "date-mdy" } } } });
    await runner.kick();
    expect((await w.member.call("POST", `/api/imports/${id}/back`, {})).statusCode).toBe(200);
    const again = tableOf((await ready(w.member, PLACES, { sourceKey: "Trip", destination: "private" })).view);
    expect(again).toMatchObject({ choice: { title: null, columns: ["inferred", "inferred", "inferred", "date-mdy"] }, kept: true });
  });
});

describe("negative", () => {
  it("doesn't use another member's private choices, another export's, or another workspace's", async () => {
    const w = await workspace();
    await trial(w.member, "Trip");
    const other = await ready(w.owner, PLACES, { sourceKey: "Trip" });
    expect(tableOf(other.view)["choice"]).toEqual(DEFAULTS);
    expect(tableOf(other.view)["kept"]).toBeUndefined();
    await w.owner.call("POST", `/api/imports/${other.id}/cancel`, {});
    expect(tableOf((await ready(w.member, PLACES, { sourceKey: "Trip 2" })).view)["choice"]).toEqual(DEFAULTS);
    const x = await workspace();
    expect(tableOf((await ready(x.member, PLACES, { sourceKey: "Trip" })).view)["choice"]).toEqual(DEFAULTS);
  });

  it("starts as found once the trial is deleted for good, or was cancelled before it began", async () => {
    const w = await workspace();
    await trial(w.member, "Trip");
    await pool.query("DELETE FROM app.page WHERE workspace_id = $1", [w.id]);
    const { id, view } = await ready(w.member, PLACES, { sourceKey: "Trip" });
    expect(tableOf(view)["choice"]).toEqual(DEFAULTS);
    await choices(w.member, id, { databases: { [tableOf(view)["id"]]: { title: null } } });
    await w.member.call("POST", `/api/imports/${id}/cancel`, {});
    expect(tableOf((await ready(w.member, PLACES, { sourceKey: "Trip" })).view)["choice"]).toEqual(DEFAULTS);
  });

  it("leaves a reading out once a cell no longer fits it, and still refuses it", async () => {
    const w = await workspace();
    await trial(w.member, "Trip");
    // Paid can only be month first now: its second day is past 12.
    const { id, view } = await ready(w.member, withCosts('Item,Code,Price,Paid\nTea,007,"1,234",03/04/2026\nCake,008,"2,500",05/16/2026\n'), { sourceKey: "Trip" });
    expect(tableOf(view)).toMatchObject({ choice: { title: 1, columns: ["inferred", "inferred", "number", "inferred"] }, kept: true });
    expect((await choices(w.member, id, { databases: { [tableOf(view)["id"]]: { columns: { 3: "date-dmy" } } } })).statusCode).toBe(400);
  });
});

describe("edge cases", () => {
  it("goes by columns' names: moved, renamed, new and gone ones, and a title column that's gone", async () => {
    const w = await workspace();
    await trial(w.member, "Trip");
    const { view } = await ready(w.member, withCosts('Paid,Item,Cost,Price,Extra\n03/04/2026,Tea,"9,999","1,234","5,678"\n05/06/2026,Cake,"8,888","2,500","6,789"\n'), { sourceKey: "Trip" });
    const costs = tableOf(view);
    expect(costs["columns"].map((c: { name: string }) => c.name)).toEqual(["Paid", "Item", "Cost", "Price", "Extra"]);
    expect(costs["choice"]["columns"]).toEqual(["date-dmy", "inferred", "inferred", "number", "inferred"]);
    // Code titled the rows; without it, the first column still read as text does, not the date.
    expect(costs["choice"]["title"]).toBe(1);
    await w.member.call("POST", `/api/imports/${view["id"]}/cancel`, {});
    // With none left as text, rows have no titles.
    const none = await ready(w.member, withCosts('Paid,Price\n03/04/2026,"1,234"\n05/06/2026,"2,500"\n'), { sourceKey: "Trip" });
    expect(tableOf(none.view)["choice"]).toEqual({ title: null, columns: ["date-dmy", "number"] });
  });

  it("says nothing was filled in where the choices are what they'd be anyway", async () => {
    const w = await workspace();
    const first = await imported(w.member, PLACES, { sourceKey: "Trip", destination: "private" });
    await w.member.call("POST", `/api/imports/${first["id"]}/back`, {});
    const { view } = await ready(w.member, PLACES, { sourceKey: "Trip" });
    for (const name of ["costs", "Cities"]) expect(tableOf(view, name)["kept"], name).toBeUndefined();
    expect(tableOf(view)["choice"]).toEqual(DEFAULTS);
  });

  it("leaves a table it adds to as before, whatever a later private trial chose", async () => {
    const w = await workspace();
    await imported(w.member, PLACES, { sourceKey: "Trip" });
    await trial(w.member, "Trip");
    const costs = tableOf((await ready(w.member, PLACES, { sourceKey: "Trip" })).view);
    expect(costs).toMatchObject({ fixed: true, choice: DEFAULTS });
    expect(costs["kept"]).toBeUndefined();
  });

  it("keeps a choice of text over a type that was found", async () => {
    const w = await workspace();
    const { id, view } = await ready(w.member, EXPORT, { sourceKey: "People", destination: "private" });
    await w.member.call("POST", `/api/imports/${id}/start`, { databases: { [tableOf(view, "people")["id"]]: { columns: { 1: "text" } } } });
    await runner.kick();
    await w.member.call("POST", `/api/imports/${id}/back`, {});
    expect(tableOf((await ready(w.member, EXPORT, { sourceKey: "People" })).view, "people")).toMatchObject({ choice: { title: 0, columns: ["inferred", "text", "inferred"] }, kept: true });
  });

  it("goes by the last import once the imports' own records are swept away", async () => {
    const w = await workspace();
    const plain = async () => {
      const { id, view } = await ready(w.member, PLACES, { sourceKey: "Trip" });
      await w.member.call("POST", `/api/imports/${id}/start`, { databases: { [tableOf(view)["id"]]: { title: null, columns: { 2: "text", 3: "text" } } } });
      await runner.kick();
      expect((await w.member.call("POST", `/api/imports/${id}/back`, {})).statusCode).toBe(200);
    };
    // The team's record is the older one made, and the newer one written.
    await plain();
    await trial(w.member, "Trip");
    await plain();
    await pool.query("DELETE FROM app.import_job WHERE workspace_id = $1", [w.id]);
    expect(tableOf((await ready(w.member, PLACES, { sourceKey: "Trip" })).view)["choice"]).toEqual({ title: null, columns: ["inferred", "inferred", "inferred", "inferred"] });
  });

  it("doesn't take a title column missing from one version for rows without titles", async () => {
    const w = await workspace();
    await trial(w.member, "Trip", { back: false });
    const without = 'Item,Price,Paid\nTea,"1,234",03/04/2026\nCake,"2,501",05/06/2026\n';
    // Twice, as the second goes by what the first recorded.
    for (const text of [without, without.replace("2,501", "2,502")]) expect((await imported(w.member, withCosts(text), { sourceKey: "Trip", destination: "private" }))["state"]).toBe("done");
    expect(tableOf((await ready(w.member, PLACES, { sourceKey: "Trip" })).view)).toMatchObject({ choice: CHOSEN, kept: true });
  });
});
