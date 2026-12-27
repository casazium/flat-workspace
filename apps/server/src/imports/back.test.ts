import { testDatabase } from "@workspace/db/testing";
import { decodeDoc, replaceBody, yDocToDoc } from "@workspace/editor";
import { inlineHost } from "@workspace/import/testing/host";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { memberAccess } from "@workspace/sync/access";
import { PageSocket, TEST_BACKOFF } from "@workspace/sync/client";
import { startPageServer, type PageServer } from "@workspace/sync/server";
import { acquire, compact } from "@workspace/sync/store";
import { DEV_SECRET, issueToken } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { DiskFiles } from "../attachments/files.ts";
import { createInvite, ensureWorkspace } from "../invites.ts";
import { memoryTransport } from "../mail.ts";
import { lookBack, takeBack } from "./back.ts";
import { syncBodies, type Bodies } from "./bodies.ts";
import { storedBody } from "./earlier.ts";
import { loadJob } from "./jobs.ts";
import { RawFiles } from "./raw.ts";
import { ImportRunner } from "./runner.ts";
import { writeJob } from "./write.ts";

/**
 * Taking an import back (docs/design/guided-import.md, part 4; decision 0154): what it made goes to the trash, less
 * anything changed in the workspace since, all at once or not at all.
 */

const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
const QUOTA = 64 * 1024;
let root: string;
let raw: RawFiles;
let files: DiskFiles;
let sync: PageServer;
let bodies: Bodies;
let runner: ImportRunner;
let app: FastifyInstance;
/** The same API without a runner, for a job run by hand. */
let manual: FastifyInstance;
/** Where browsers' calls go. */
let target: () => FastifyInstance = () => app;
let wsN = 0;
let count = 0;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "fw-back-"));
  files = new DiskFiles(root);
  raw = new RawFiles(join(root, "imports"));
  sync = await startPageServer({ pool, tokenSecret: DEV_SECRET, access: memberAccess(pool), retryBaseMs: 5 });
  bodies = syncBodies({ url: sync.url, secret: DEV_SECRET, timeoutMs: 10_000 });
  runner = new ImportRunner({ pool, raw, files, quotaBytes: QUOTA, host: inlineHost, bodies, log: () => {} });
  app = buildApp({ bodies, pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, files, attachmentLimits: { maxBytes: 16 * 1024, quotaBytes: QUOTA }, imports: { raw, runner } });
  manual = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, files, attachmentLimits: { maxBytes: 16 * 1024, quotaBytes: QUOTA }, imports: { raw, runner: null } });
});
afterAll(async () => {
  await runner.stop();
  await app.close();
  await manual.close();
  await sync.stop();
  await db.drop();
  await rm(root, { recursive: true, force: true });
});

type Call = (method: string, url: string, payload?: object, extra?: Record<string, string>) => Promise<LightMyRequestResponse>;
type Browser = { call: Call; userId: string };
async function signedIn(role: "owner" | "member" | "guest", workspace: string): Promise<Browser> {
  const n = ++count;
  const email = `takeback${n}@example.test`;
  const jar = new Map<string, string>();
  const call: Call = async (method, url, payload, extra = {}) => {
    const headers: Record<string, string> = { "x-real-ip": `10.9.${Math.floor(n / 250)}.${n % 250}`, origin: ORIGIN, "x-workspace-id": workspace, ...extra };
    if (jar.size > 0) headers["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await target().inject({ method: method as "POST", url, headers, ...(payload === undefined ? {} : { payload }) });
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
  expect((await call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Taker ${n}` })).statusCode).toBe(200);
  const userId = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  return { call, userId };
}

type W = { id: string; member: Browser; other: Browser };
async function workspace(): Promise<W> {
  const id = `w_back_${++wsN}`;
  await ensureWorkspace(pool, id, `Back ${wsN}`);
  return { id, member: await signedIn("member", id), other: await signedIn("member", id) };
}

type Files = Record<string, string>;
type Data = Record<string, any>;
const json = (res: LightMyRequestResponse): Data => res.json() as Data;

async function ready(b: Browser, exported: Files, to: object = { destination: "top" }): Promise<{ id: string; preview: Data }> {
  const made = await b.call("POST", "/api/imports", { sourceKey: "Export", ...to });
  expect(made.statusCode, made.body).toBe(201);
  const id = json(made)["id"] as string;
  for (const [path, text] of Object.entries(exported)) {
    const bytes = Buffer.from(text);
    const res = await b.call("PUT", `/api/imports/${id}/files?path=${encodeURIComponent(path)}&offset=0&size=${bytes.length}`, bytes, { "content-type": "application/octet-stream" });
    expect(res.statusCode, res.body).toBe(200);
  }
  expect((await b.call("POST", `/api/imports/${id}/read`, {})).statusCode).toBe(200);
  await runner.kick();
  const view = json(await b.call("GET", `/api/imports/${id}`));
  expect(view["state"], JSON.stringify(view["problem"])).toBe("ready");
  return { id, preview: view["preview"] };
}
/** Imports `exported`, a folder named Books as a database; returns the job's id. */
async function imported(b: Browser, exported: Files, to?: object, body: object = {}): Promise<string> {
  const { id, preview } = await ready(b, exported, to);
  const databases = Object.fromEntries((preview["databases"] as { id: string; path: string; folder?: boolean; fixed?: boolean }[]).filter((d) => d.folder === true && d.path === "Books" && d.fixed !== true).map((d) => [d.id, { as: "database" }]));
  await start(b, id, { databases, ...body });
  return id;
}
async function start(b: Browser, id: string, body: object = {}): Promise<void> {
  const started = await b.call("POST", `/api/imports/${id}/start`, body);
  expect(started.statusCode, started.body).toBe(200);
  await runner.kick();
  const view = json(await b.call("GET", `/api/imports/${id}`));
  expect(view["state"], JSON.stringify(view["problem"])).toBe("done");
}

type Row = { id: string; parent_id: string | null; title: string; kind: string; trashed: string | null };
const pagesOf = async (workspaceId: string) =>
  (await pool.query<Row>(`SELECT id, parent_id, title, kind, trashed_at::text AS trashed FROM app.page WHERE workspace_id = $1 ORDER BY title, id`, [workspaceId])).rows;
const page = async (workspaceId: string, title: string) => (await pagesOf(workspaceId)).find((p) => p.title === title)!;
const titles = async (workspaceId: string, trashed: boolean) => (await pagesOf(workspaceId)).filter((p) => (p.trashed !== null) === trashed).map((p) => p.title);
/** An operation as a device sends it. */
async function op(b: Browser, kind: "PUT" | "PATCH" | "DELETE", table: string, id: string, data?: object, props?: string[]): Promise<void> {
  const res = await b.call("POST", "/api/sync/upload", {
    installId: `test.${++count}`,
    ops: [{ op: kind, table, id, metadata: JSON.stringify({ opId: `o${++count}`, createdAt: Date.now(), ...(props === undefined ? {} : { props }) }), ...(data === undefined ? {} : { data }) }],
  });
  expect(res.json(), res.body).toEqual({ results: [expect.objectContaining({ status: "applied" })] });
}
const trash = (b: Browser, id: string) => op(b, "PATCH", "page", id, { trashed_at: new Date().toISOString() });
/** Deletes a page in the trash for good, as its screen does. */
async function destroy(b: Browser, page: string): Promise<void> {
  const look = await b.call("POST", "/api/trash/look", { page });
  expect((await b.call("POST", "/api/trash/delete", { page, mark: (look.json() as { mark: string }).mark })).json()).toEqual({ deleted: expect.any(Number) });
  expect((await pool.query("SELECT 1 FROM app.page WHERE id = $1", [page])).rowCount).toBe(0);
}
const restore = (b: Browser, id: string) => op(b, "PATCH", "page", id, { trashed_at: null });
const property = async (databaseId: string, name: string) => (await pool.query<{ id: string; property: Data }>("SELECT id, property FROM app.database_property WHERE database_id = $1 AND property->>'name' = $2", [databaseId, name])).rows[0]!;
const setCell = async (b: Browser, databaseId: string, row: string, column: string, value: unknown) => {
  const { id } = await property(databaseId, column);
  await op(b, "PATCH", "row_values", (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE parent_id = $1 AND title = $2", [databaseId, row])).rows[0]!.id, { cells: JSON.stringify({ [id]: value }) }, [id]);
};

/** Edits a page's body as `b`, through the page service, as their editor would. */
async function editBody(b: Browser, pageId: string, text: string | null): Promise<void> {
  const socket = new PageSocket(sync.url, TEST_BACKOFF);
  try {
    const handle = socket.open(pageId, issueToken({ sub: b.userId, name: "Editor" }, { secret: DEV_SECRET }));
    await waitFor(() => handle.status === "open", "the page to open");
    replaceBody(handle.doc, { type: "doc", content: [{ type: "paragraph", ...(text === null ? {} : { content: [{ type: "text", text }] }) }] }, "test");
    await waitFor(() => handle.saved, "the edit to be saved");
  } finally {
    socket.destroy();
  }
}
async function waitFor(condition: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

type Look = { goes: { pages: number; databases: number; rows: number }; stayed: number; stays: { title: string; why: string; kind: string }[]; trashed: number };
const look = async (b: Browser, id: string): Promise<Look> => {
  const res = await b.call("GET", `/api/imports/${id}/back`);
  expect(res.statusCode, res.body).toBe(200);
  return json(res) as Look;
};
const back = (b: Browser, id: string) => b.call("POST", `/api/imports/${id}/back`, {});
const taken = async (b: Browser, id: string): Promise<Data> => {
  const res = await back(b, id);
  expect(res.statusCode, res.body).toBe(200);
  return json(res)["takenBack"] as Data;
};
/** The API says it can't be taken back, for this reason, in all three places, and nothing goes. */
async function refused(b: Browser, id: string, why: RegExp, status = 409): Promise<void> {
  const before = await pool.query("SELECT id, trashed_at FROM app.page ORDER BY id");
  for (const res of [await b.call("GET", `/api/imports/${id}/back`), await back(b, id)]) {
    expect(res.statusCode, res.body).toBe(status);
    expect(json(res)["error"]).toMatch(why);
  }
  expect((await pool.query("SELECT id, trashed_at FROM app.page ORDER BY id")).rows).toEqual(before.rows);
}

/** Notes holds Plan and the table people; Books is a folder made a database; Welcome is alone. */
const V1: Files = {
  "Notes/index.md": "# Notes\n\nThe index.",
  "Notes/plan.md": "# Plan\n\nShip it.",
  "Notes/people.csv": "Name,Age,Team\nAda,36,Core\nGrace,45,Infra\nLinus,50,Core\n",
  "Books/dune.md": "---\npages: 612\n---\n# Dune\n\nSand.",
  "Books/emma.md": "---\npages: 474\n---\n# Emma\n\nHats.",
  "Welcome.md": "# Welcome\n\nHello.",
};
const ALL = ["Ada", "Books", "Dune", "Emma", "Grace", "Linus", "Notes", "Plan", "Welcome", "people"];
const PEOPLE = ["Ada", "Grace", "Linus"];
const sorted = (a: string[]) => [...a].sort((x, y) => (x < y ? -1 : 1));

describe("positive", () => {
  it("moves everything an import made to the trash, as one, and says what went", async () => {
    const w = await workspace();
    await op(w.member, "PUT", "page", `p_mine_${wsN}`, { workspace_id: w.id, title: "Mine", sort_key: "a" });
    const id = await imported(w.member, V1);
    expect(json(await w.member.call("GET", `/api/imports/${id}`))).toMatchObject({ canTakeBack: true, takenBack: null });
    expect(await look(w.member, id)).toEqual({ goes: { pages: 3, databases: 2, rows: 5 }, stayed: 0, stays: [], trashed: 0 });
    expect(await titles(w.id, true)).toEqual([]);
    expect(await taken(w.member, id)).toEqual({ at: expect.any(String), pages: 3, databases: 2, rows: 5, stayed: 0 });
    expect(sorted(await titles(w.id, true))).toEqual(ALL);
    expect(await titles(w.id, false)).toEqual(["Mine"]);
    expect(new Set((await pagesOf(w.id)).flatMap((p) => p.trashed ?? [])).size).toBe(1);
  });

  it("brings back a page with everything that went with it, from the trash", async () => {
    const w = await workspace();
    await taken(w.member, await imported(w.member, V1));
    await restore(w.other, (await page(w.id, "Notes")).id);
    expect(sorted(await titles(w.id, false))).toEqual(sorted(["Notes", "Plan", "people", ...PEOPLE]));
  });

  it("makes new pages when the export is imported again, and their rows are the new ones after that", async () => {
    const w = await workspace();
    await taken(w.member, await imported(w.member, V1));
    const old = new Set((await pagesOf(w.id)).map((p) => p.id));
    const again = await ready(w.member, V1);
    expect(again.preview["reimport"]).toBeUndefined();
    await w.member.call("POST", `/api/imports/${again.id}/cancel`, {});
    await imported(w.member, V1);
    const live = (await pagesOf(w.id)).filter((p) => p.trashed === null);
    expect(sorted(live.map((p) => p.title))).toEqual(ALL);
    expect(live.filter((p) => old.has(p.id))).toEqual([]);
    expect((await pool.query("SELECT 1 FROM app.import_item WHERE workspace_id = $1 AND taken_back_at IS NOT NULL", [w.id])).rows).toEqual([]);
    // A third import changes the new table, not the one in the trash.
    const third = await imported(w.member, { ...V1, "Notes/people.csv": "Name,Age,Team\nAda,37,Core\nGrace,45,Infra\nLinus,50,Core\n" });
    expect((await loadJob(pool, third))!.result).toMatchObject({ updated: { pages: 0, rows: 1 }, unchanged: 6, left: [] });
    const ages = await pool.query<{ trashed: boolean; age: number }>(
      `SELECT p.trashed_at IS NOT NULL AS trashed, (SELECT (v.cells ->> d.id)::int FROM app.database_property d WHERE d.database_id = p.parent_id AND d.property ->> 'name' = 'Age') AS age
       FROM app.page p JOIN app.row_values v ON v.id = p.id WHERE p.workspace_id = $1 AND p.title = 'Ada' ORDER BY 1`,
      [w.id],
    );
    expect(ages.rows).toEqual([
      { trashed: false, age: 37 },
      { trashed: true, age: 36 },
    ]);
  });

  it("knows what was restored: importing again then changes nothing", async () => {
    const w = await workspace();
    await taken(w.member, await imported(w.member, V1));
    for (const t of ["Notes", "Books", "Welcome"]) await restore(w.member, (await page(w.id, t)).id);
    const { preview } = await ready(w.member, V1);
    expect(preview["reimport"]).toMatchObject({ added: { pages: 0, databases: 0, rows: 0 }, changed: { pages: 0, rows: 0 } });
  });

  it("takes back a cancelled import, which wrote only a part", async () => {
    const w = await workspace();
    const { id } = await ready(w.member, V1);
    target = () => manual;
    try {
      expect((await w.member.call("POST", `/api/imports/${id}/start`, {})).statusCode).toBe(200);
      let batches = 0;
      await writeJob({ pool, raw, files, quotaBytes: QUOTA, stopping: () => batches++ >= 2 }, (await loadJob(pool, id))!);
      expect(json(await w.member.call("POST", `/api/imports/${id}/cancel`, {}))).toMatchObject({ state: "cancelled", canTakeBack: true });
    } finally {
      target = () => app;
    }
    const written = await titles(w.id, false);
    expect(written).toContain("Plan");
    expect(written).not.toContain("Ada");
    await taken(w.member, id);
    expect(await titles(w.id, false)).toEqual([]);
  });

  it("lets an owner take back a member's import, and a member their Private one", async () => {
    const w = await workspace();
    const owner = await signedIn("owner", w.id);
    const id = await imported(w.member, { "A.md": "# A" });
    expect(json(await owner.call("GET", "/api/imports"))["imports"][0]).toMatchObject({ id, canTakeBack: true });
    expect(await taken(owner, id)).toMatchObject({ pages: 1 });
    const mine = await imported(w.member, { "B.md": "# B" }, { destination: "private" });
    expect(await taken(w.member, mine)).toMatchObject({ pages: 1, stayed: 0 });
  });

  it("takes back only the new pages of an import that changed nothing made before", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const second = await imported(w.member, { ...V1, "Notes/later.md": "# Later" });
    expect(await taken(w.member, second)).toMatchObject({ pages: 1, rows: 0 });
    expect(await titles(w.id, true)).toEqual(["Later"]);
  });
});

/** Shares a page with a new guest, by email's stand-in: a guest already in the workspace. */
async function share(w: W, pageId: string): Promise<void> {
  const guest = (await signedIn("guest", w.id)).userId;
  await op(w.member, "PUT", "page_share", `${guest}:${pageId}`, { user_id: guest, page_id: pageId, level: "view" });
}

const propertyId = (name: string) => `p_${`${name}${++count}`.padEnd(22, "0")}`;

/** One thing changed here, then what stays and why; the rest goes. */
type Case = [string, (w: W) => Promise<void>, Record<string, string>];
const CHANGED: Case[] = [
  ["a page's words", async (w) => editBody(w.other, (await page(w.id, "Plan")).id, "Mine"), { Plan: "words", Notes: "holds" }],
  ["a page's name", async (w) => op(w.other, "PATCH", "page", (await page(w.id, "Notes")).id, { title: "Our notes" }), { "Our notes": "place" }],
  ["a page's icon", async (w) => op(w.other, "PATCH", "page", (await page(w.id, "Welcome")).id, { icon: "🚀" }), { Welcome: "place" }],
  ["a page's order", async (w) => op(w.other, "PATCH", "page", (await page(w.id, "Welcome")).id, { sort_key: "zz" }), { Welcome: "place" }],
  ["a page moved elsewhere, with what's in it", async (w) => op(w.other, "PATCH", "page", (await page(w.id, "Notes")).id, { parent_id: (await page(w.id, "Welcome")).id }), { Notes: "place", Plan: "inside", people: "inside", Welcome: "holds" }],
  ["a page shared, with what's in it", async (w) => share(w, (await page(w.id, "Notes")).id), { Notes: "shared", Plan: "inside", people: "inside" }],
  ["a public link", async (w) => op(w.member, "PUT", "page_link", `l_back_${wsN}_0123456789`, { page_id: (await page(w.id, "Plan")).id, token_hash: `${wsN}`.padStart(64, "0") }), { Plan: "shared", Notes: "holds" }],
  ["a comment", async (w) => op(w.other, "PUT", "comment_thread", `th${wsN}_0123456789abcdef`, { page_id: (await page(w.id, "Welcome")).id, block_id: "b1", anchor_start: null, anchor_end: null, quote: "Hello" }), { Welcome: "comments" }],
  ["a page added inside", async (w) => op(w.other, "PUT", "page", `p_added_${wsN}`, { workspace_id: w.id, parent_id: (await page(w.id, "Plan")).id, title: "New", sort_key: "a" }), { Plan: "added", Notes: "holds" }],
  ["a cell", async (w) => setCell(w.other, (await page(w.id, "people")).id, "Ada", "Age", 99), { people: "table", Notes: "holds" }],
  ["a row's name", async (w) => op(w.other, "PATCH", "page", (await page(w.id, "Ada")).id, { title: "Ada L." }), { people: "table", Notes: "holds" }],
  ["a row added", async (w) => op(w.other, "PUT", "page", `p_row_${wsN}`, { workspace_id: w.id, parent_id: (await page(w.id, "people")).id, title: "New", sort_key: "z", kind: "row" }), { people: "table", Notes: "holds" }],
  ["a row trashed", async (w) => trash(w.other, (await page(w.id, "Ada")).id), { people: "table", Notes: "holds" }],
  ["a row's own page written on", async (w) => editBody(w.other, (await page(w.id, "Ada")).id, "Met her"), { people: "words", Notes: "holds" }],
  ["the words of a row made from a page", async (w) => editBody(w.other, (await page(w.id, "Dune")).id, "Spice"), { Books: "words" }],
  ["a column renamed", async (w) => {
    const db = (await page(w.id, "people")).id;
    const p = await property(db, "Age");
    await op(w.other, "PATCH", "database_property", p.id, { property: JSON.stringify({ ...p.property, name: "Years" }) });
  }, { people: "table", Notes: "holds" }],
  ["a formula", async (w) => {
    const [db, id] = [(await page(w.id, "people")).id, propertyId("formula")];
    await op(w.other, "PUT", "database_property", id, { database_id: db, position: "z", property: JSON.stringify({ id, name: "Next", version: 0, deletedAt: null, type: "formula" }) });
    await op(w.other, "PUT", "formula_definition", id, { database_id: db, language_version: 1, source: "1", rev: 0 });
  }, { people: "table", Notes: "holds" }],
  ["a link from another table", async (w) => {
    const [db, to, id] = [`p_projects_${wsN}`, (await page(w.id, "people")).id, propertyId("links")];
    await op(w.other, "PUT", "page", db, { workspace_id: w.id, title: "Projects", sort_key: "z", kind: "database" });
    await op(w.other, "PUT", "database_property", id, { database_id: db, position: "a", property: JSON.stringify({ id, name: "Who", version: 0, deletedAt: null, type: "relation", targetDatabaseId: to }) });
  }, { people: "table", Notes: "holds" }],
  ["a page added inside a row", async (w) => op(w.other, "PUT", "page", `p_inrow_${wsN}`, { workspace_id: w.id, parent_id: (await page(w.id, "Ada")).id, title: "New", sort_key: "a" }), { people: "holds", Notes: "holds" }],
  ["a comment on a row", async (w) => op(w.other, "PUT", "comment_thread", `tr${wsN}_0123456789abcdef`, { page_id: (await page(w.id, "Dune")).id, block_id: "b1", anchor_start: null, anchor_end: null, quote: "Sand" }), { Books: "comments" }],
  ["a table moved", async (w) => op(w.other, "PATCH", "page", (await page(w.id, "people")).id, { parent_id: null }), { people: "table" }],
  ["a view", async (w) => {
    const v = (await pool.query<{ id: string; view: Data }>("SELECT id, view FROM app.database_view WHERE database_id = $1", [(await page(w.id, "people")).id])).rows[0]!;
    await op(w.other, "PATCH", "database_view", v.id, { view: JSON.stringify({ ...v.view, name: "Everyone" }) });
  }, { people: "table", Notes: "holds" }],
];

describe("negative", () => {
  it.each(CHANGED)("leaves what was changed: %s", async (_name, change, stays) => {
    const w = await workspace();
    const id = await imported(w.member, V1);
    const before = await titles(w.id, false);
    await change(w);
    const seen = await look(w.member, id);
    expect(Object.fromEntries(seen.stays.map((s) => [s.title, s.why]))).toEqual(stays);
    expect(seen.stayed).toBe(Object.keys(stays).length);
    const already = new Set(await titles(w.id, true));
    const went = await taken(w.member, id);
    expect(went).toMatchObject({ ...seen.goes, stayed: seen.stayed });
    // Whatever isn't named went, and only that: a table that stays keeps its rows, and one that goes takes them.
    const kept = new Set(Object.keys(stays));
    const rows: Record<string, string[]> = { people: PEOPLE, Books: ["Dune", "Emma"] };
    const expected = before.filter((t) => ["Notes", "Plan", "Welcome", "people", "Books"].includes(t) && !kept.has(t) && !(t === "Notes" && kept.has("Our notes")));
    for (const [table, names] of Object.entries(rows)) if (!kept.has(table)) expected.push(...names);
    expect(sorted((await titles(w.id, true)).filter((t) => !already.has(t)))).toEqual(sorted(expected));
    // Whatever stayed can be reached: nothing live is under something in the trash.
    const all = new Map((await pagesOf(w.id)).map((p) => [p.id, p]));
    expect([...all.values()].filter((p) => p.trashed === null && p.parent_id !== null && all.get(p.parent_id)!.trashed !== null)).toEqual([]);
  });

  it("refuses while the import is open, and once it's taken back does nothing more", async () => {
    const w = await workspace();
    const { id } = await ready(w.member, V1);
    await refused(w.member, id, /still open/);
    await w.member.call("POST", `/api/imports/${id}/cancel`, {});
    // Cancelled before it wrote anything.
    await refused(w.member, id, /no record of any page/);
    const done = await imported(w.member, { "A.md": "# A" });
    const first = await taken(w.member, done);
    await restore(w.member, (await page(w.id, "A")).id);
    expect(await taken(w.member, done)).toEqual(first);
    expect(await titles(w.id, false)).toEqual(["A"]);
    expect((await w.member.call("GET", `/api/imports/${done}/back`)).json()).toMatchObject({ error: expect.stringContaining("already taken back") });
  });

  it("refuses an import that changed an earlier one's pages, and one a later import changed", async () => {
    const w = await workspace();
    const first = await imported(w.member, V1);
    const second = await imported(w.member, { ...V1, "Notes/plan.md": "# Plan\n\nShip it twice.", "Notes/later.md": "# Later" });
    await refused(w.member, second, /may have changed pages an earlier import made/);
    await refused(w.member, first, /later import changed/);
  });

  it("refuses an import that only added rows to an earlier one's table", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    await refused(w.member, await imported(w.member, { ...V1, "Notes/people.csv": `${V1["Notes/people.csv"]}Alan,41,Core\n` }), /may have changed pages an earlier import made/);
  });

  it("refuses an import from before what was made was recorded, and a whole workspace's", async () => {
    const w = await workspace();
    const id = await imported(w.member, { "A.md": "# A" });
    await pool.query("UPDATE app.import_job SET preview = '{\"export\": {}}' WHERE id = $1", [id]);
    await refused(w.member, id, /whole workspace/);
    await pool.query("UPDATE app.import_job SET preview = preview - 'export' WHERE id = $1", [id]);
    await pool.query("DELETE FROM app.import_made WHERE job_id = $1", [id]);
    await refused(w.member, id, /no record/);
    expect(json(await w.member.call("GET", `/api/imports/${id}`))).toMatchObject({ canTakeBack: false });
  });

  it("is for whoever ran it, owners and admins: not another member, a guest, or anyone else's Private pages", async () => {
    const w = await workspace();
    const [owner, guest] = [await signedIn("owner", w.id), await signedIn("guest", w.id)];
    const id = await imported(w.member, { "A.md": "# A" });
    await refused(w.other, id, /not found/, 404);
    await refused(guest, id, /not found/, 404);
    const stranger = await workspace();
    await refused(stranger.member, id, /not found/, 404);
    const mine = await imported(w.member, { "Secret.md": "# Secret" }, { destination: "private" });
    await refused(owner, mine, /Only the member whose Private pages/);
    expect(json(await owner.call("GET", `/api/imports/${mine}`))).toMatchObject({ canTakeBack: false });
    // The one who ran it was removed.
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1 AND workspace_id = $2", [w.member.userId, w.id]);
    await refused(w.member, id, /not found/, 404);
  });

  it("refuses a request with no JSON body, as a cross-site form sends", async () => {
    const w = await workspace();
    const id = await imported(w.member, { "A.md": "# A" });
    expect((await w.member.call("POST", `/api/imports/${id}/back`)).statusCode).toBe(400);
    expect(await titles(w.id, true)).toEqual([]);
  });

  it("refuses when everything was changed, and names what stays", async () => {
    const w = await workspace();
    const id = await imported(w.member, { "A.md": "# A" });
    await op(w.other, "PATCH", "page", (await page(w.id, "A")).id, { title: "B" });
    expect(await look(w.member, id)).toEqual({ goes: { pages: 0, databases: 0, rows: 0 }, stayed: 1, stays: [{ id: expect.any(String), title: "B", kind: "page", why: "place" }], trashed: 0 });
    expect(json(await back(w.member, id))["error"]).toMatch(/Nothing to take back/);
  });

  it("waits for another import that is being written", async () => {
    const w = await workspace();
    const id = await imported(w.member, { "A.md": "# A" });
    await pool.query("INSERT INTO app.import_job (id, workspace_id, created_by, destination, source_key, state) VALUES ($1, $2, $3, 'top', 'Other', 'writing')", [`j_other_${wsN}_0123456789abcdef`, w.id, w.other.userId]);
    expect(json(await back(w.member, id))["error"]).toMatch(/Another import is still running/);
    expect(await titles(w.id, true)).toEqual([]);
    await pool.query("DELETE FROM app.import_job WHERE id = $1", [`j_other_${wsN}_0123456789abcdef`]);
    expect(await taken(w.member, id)).toMatchObject({ pages: 1 });
  });
});

/** A pool that runs `work` once, just before the first statement holding `sql`, as when someone else is quicker. */
function before(sql: string, work: () => Promise<unknown>, times = 1): pg.Pool {
  let left = times;
  const hook = async (q: unknown) => {
    if (left > 0 && typeof q === "string" && q.includes(sql)) {
      left--;
      await work();
    }
  };
  const wrap = <T extends object>(on: T): T =>
    new Proxy(on, {
      get(t, k) {
        if (k === "connect") return async () => wrap(await (t as unknown as pg.Pool).connect());
        if (k === "query") return async (...a: unknown[]) => (await hook(a[0]), (t as unknown as { query: (...a: unknown[]) => unknown }).query(...a));
        const v = Reflect.get(t, k) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
  return wrap(pool);
}

describe("edge cases", () => {
  const asker = (b: Browser) => ({ userId: b.userId, role: "member" as const });

  it("isn't put off by what was undone, only opened, or a favorite", async () => {
    const w = await workspace();
    const id = await imported(w.member, V1);
    const [plan, ada] = [await page(w.id, "Plan"), await page(w.id, "Ada")];
    await op(w.other, "PATCH", "page", plan.id, { title: "Other" });
    await op(w.other, "PATCH", "page", plan.id, { title: "Plan" });
    await trash(w.other, plan.id);
    await restore(w.other, plan.id);
    // A column widened (decision 0161) and given a total (0172), as a device sends it.
    const v = (await pool.query<{ id: string; view: Data }>("SELECT id, view FROM app.database_view WHERE database_id = $1", [(await page(w.id, "people")).id])).rows[0]!;
    await op(w.other, "PATCH", "database_view", v.id, { view: JSON.stringify({ ...v.view, columnWidths: { title: 400 }, columnTotals: { title: "rows" } }) });
    expect((await pool.query("SELECT view->'columnWidths' AS w, view->'columnTotals' AS t FROM app.database_view WHERE id = $1", [v.id])).rows).toEqual([{ w: { title: 400 }, t: { title: "rows" } }]);
    // A row's page opened, with nothing written on it.
    await editBody(w.other, ada.id, null);
    const link = `l_gone_${wsN}_0123456789`;
    await op(w.member, "PUT", "page_link", link, { page_id: plan.id, token_hash: `a${wsN}`.padStart(64, "0") });
    await op(w.member, "PATCH", "page_link", link, { revoked_at: new Date().toISOString() });
    await op(w.other, "PUT", "favorite", `${w.other.userId}:${plan.id}`, { page_id: plan.id, sort_key: "a" });
    expect(await look(w.member, id)).toMatchObject({ goes: { pages: 3, databases: 2, rows: 5 }, stayed: 0 });
  });

  it("leaves what is already in the trash there, with its own day, and makes it anew next time too", async () => {
    const w = await workspace();
    const id = await imported(w.member, { "A.md": "# A", "B.md": "# B" });
    await trash(w.other, (await page(w.id, "A")).id);
    const stamp = (await page(w.id, "A")).trashed;
    expect(await look(w.member, id)).toMatchObject({ goes: { pages: 1 }, trashed: 1 });
    expect(await taken(w.member, id)).toMatchObject({ pages: 1, stayed: 0 });
    expect((await page(w.id, "A")).trashed).toBe(stamp);
    await imported(w.member, { "A.md": "# A", "B.md": "# B" });
    expect(await titles(w.id, false)).toEqual(["A", "B"]);
  });

  it("doesn't count as staying what was trashed inside a page that stays", async () => {
    const w = await workspace();
    const id = await imported(w.member, V1);
    await trash(w.other, (await page(w.id, "Plan")).id);
    await share(w, (await page(w.id, "Notes")).id);
    const seen = await look(w.member, id);
    expect(seen.stays.map((s) => s.title)).toEqual(["Notes", "people"]);
    expect(seen).toMatchObject({ stayed: 2, trashed: 1, goes: { pages: 1, databases: 1, rows: 2 } });
  });

  it("takes back an import whose every page was trashed by hand, so the next one makes them again", async () => {
    const w = await workspace();
    const id = await imported(w.member, { "A.md": "# A" });
    await trash(w.other, (await page(w.id, "A")).id);
    expect(await taken(w.member, id)).toMatchObject({ pages: 0, stayed: 0 });
    await imported(w.member, { "A.md": "# A" });
    expect(await titles(w.id, false)).toEqual(["A"]);
  });

  it("leaves out a page added here and trashed again, and another table's column of links that was removed", async () => {
    const w = await workspace();
    const id = await imported(w.member, V1);
    const added = `p_brief_${wsN}`;
    await op(w.other, "PUT", "page", added, { workspace_id: w.id, parent_id: (await page(w.id, "Plan")).id, title: "Brief", sort_key: "a" });
    await trash(w.other, added);
    const [db, col] = [`p_brief_db_${wsN}`, propertyId("links")];
    const links = { id: col, name: "Who", version: 0, deletedAt: null, type: "relation", targetDatabaseId: (await page(w.id, "people")).id };
    await op(w.other, "PUT", "page", db, { workspace_id: w.id, title: "Projects", sort_key: "z", kind: "database" });
    await op(w.other, "PUT", "database_property", col, { database_id: db, position: "a", property: JSON.stringify(links) });
    await op(w.other, "PATCH", "database_property", col, { property: JSON.stringify({ ...links, deletedAt: new Date().toISOString() }) });
    expect(await look(w.member, id)).toMatchObject({ goes: { pages: 3, databases: 2, rows: 5 }, stayed: 0 });
  });

  it("goes on without a page deleted for good, but keeps a table a row was deleted from", async () => {
    const w = await workspace();
    const owner = await signedIn("owner", w.id);
    const id = await imported(w.member, V1);
    for (const t of ["Welcome", "Ada"]) {
      const { id: gone } = await page(w.id, t);
      await trash(owner, gone);
      await destroy(owner, gone);
    }
    expect((await look(w.member, id)).stays.map((s) => [s.title, s.why])).toEqual([
      ["people", "table"],
      ["Notes", "holds"],
    ]);
    expect(await taken(w.member, id)).toMatchObject({ pages: 1, databases: 1, rows: 2, stayed: 2 });
  });

  it("keeps the record of a page that stayed: importing again doesn't make it twice", async () => {
    const w = await workspace();
    const id = await imported(w.member, V1);
    await editBody(w.other, (await page(w.id, "Plan")).id, "Mine");
    await taken(w.member, id);
    await imported(w.member, V1);
    expect(sorted(await titles(w.id, false))).toEqual(ALL);
    const plan = (await pagesOf(w.id)).filter((p) => p.title === "Plan");
    expect(plan).toHaveLength(1);
    expect((await pagesOf(w.id)).filter((p) => p.title === "people").map((p) => p.parent_id)).toEqual([plan[0]!.parent_id, plan[0]!.parent_id]);
  });

  it("does it once when pressed twice at the same moment", async () => {
    const w = await workspace();
    const id = await imported(w.member, V1);
    const [a, b] = await Promise.all([taken(w.member, id), taken(w.member, id)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ pages: 3, rows: 5 });
  });

  it("sees a change made between deciding and doing, and leaves that page", async () => {
    const w = await workspace();
    const id = await imported(w.member, V1);
    const { id: plan } = await page(w.id, "Plan");
    const slow = before("INSERT INTO app.write_ledger", () => editBody(w.other, plan, "Just now"));
    expect(await takeBack(slow, id, asker(w.member))).toMatchObject({ pages: 1, stayed: 2 });
    expect((await page(w.id, "Plan")).trashed).toBeNull();
  });

  it("sees a page added between deciding and doing", async () => {
    const w = await workspace();
    const id = await imported(w.member, V1);
    const { id: plan } = await page(w.id, "Plan");
    const slow = before("SELECT p.id, p.workspace_id FROM app.page p WHERE p.id = ANY", () => op(w.other, "PUT", "page", `p_late_${wsN}`, { workspace_id: w.id, parent_id: plan, title: "Late", sort_key: "a" }));
    expect(await takeBack(slow, id, asker(w.member))).toMatchObject({ stayed: 2 });
    expect((await page(w.id, "Late")).trashed).toBeNull();
  });

  it("changes nothing when the person is removed from the workspace on the way", async () => {
    const w = await workspace();
    const id = await imported(w.member, V1);
    const slow = before("INSERT INTO app.write_ledger", () => pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = $1", [w.member.userId]));
    await expect(takeBack(slow, id, asker(w.member))).rejects.toMatchObject({ status: expect.any(Number) });
    expect(await titles(w.id, true)).toEqual([]);
    expect((await loadJob(pool, id))!.takenBack).toBeNull();
  });

  it("gives up, with nothing changed, when the pages change every time it looks", async () => {
    const w = await workspace();
    const id = await imported(w.member, { "A.md": "# A", "B.md": "# B", "C.md": "# C", "D.md": "# D" });
    const names = ["A", "B", "C"];
    const busy = before("INSERT INTO app.write_ledger", async () => editBody(w.other, (await page(w.id, names.shift()!)).id, "Busy"), 3);
    await expect(takeBack(busy, id, asker(w.member))).rejects.toMatchObject({ status: 409, message: expect.stringContaining("changing these pages now") });
    expect(await titles(w.id, true)).toEqual([]);
    expect((await loadJob(pool, id))!.takenBack).toBeNull();
    expect(await takeBack(pool, id, asker(w.member))).toMatchObject({ pages: 1, stayed: 3 });
  });

  it("holds words typed on an open page, and a row's first ones, until it's done, and loses none", async () => {
    const w = await workspace();
    const id = await imported(w.member, V1);
    const [{ id: plan }, { id: ada }] = [await page(w.id, "Plan"), await page(w.id, "Ada")];
    const socket = new PageSocket(sync.url, TEST_BACKOFF);
    try {
      const handle = socket.open(plan, issueToken({ sub: w.other.userId, name: "Editor" }, { secret: DEV_SECRET }));
      await waitFor(() => handle.status === "open", "the page to open");
      const saved = async () => (await pool.query("SELECT 1 FROM page_bodies.page_update WHERE page_id = $1", [plan])).rows.length;
      const empty = (await storedBody(pool, plan))![0]!;
      let first: Promise<unknown> = Promise.resolve();
      // Just after the pages were looked at the second time: too late to be seen, so too early to be saved.
      const slow = before("SET taken_back_at =", async () => {
        replaceBody(handle.doc, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Late words" }] }] }, "test");
        first = pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2)", [ada, empty]);
        await new Promise((r) => setTimeout(r, 400));
        expect(await saved()).toBe(0);
        expect((await pool.query("SELECT 1 FROM page_bodies.page_body WHERE page_id = $1", [ada])).rows).toEqual([]);
      });
      expect(await takeBack(slow, id, asker(w.member))).toMatchObject({ pages: 3, stayed: 0 });
      await first;
      const until = Date.now() + 3_000;
      while ((await saved()) === 0 && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      expect(yDocToDoc(decodeDoc(...((await storedBody(pool, plan)) as [Uint8Array, ...Uint8Array[]]))).textContent).toBe("Late words");
    } finally {
      socket.destroy();
    }
  });

  it("doesn't take back an import that a server from before wrote a part of", async () => {
    const w = await workspace();
    const { id } = await ready(w.member, V1);
    target = () => manual;
    try {
      expect((await w.member.call("POST", `/api/imports/${id}/start`, {})).statusCode).toBe(200);
      let batches = 0;
      await writeJob({ pool, raw, files, quotaBytes: QUOTA, stopping: () => batches++ >= 2 }, (await loadJob(pool, id))!);
      // As if the first batch had been written before the update.
      await pool.query("UPDATE app.import_job SET recorded = recorded - 1 WHERE id = $1", [id]);
      await writeJob({ pool, raw, files, quotaBytes: QUOTA }, (await loadJob(pool, id))!);
    } finally {
      target = () => app;
    }
    expect((await loadJob(pool, id))!).toMatchObject({ state: "done" });
    await refused(w.member, id, /from before imports could be taken back/);
  });

  it("doesn't let another import start on pages that are being taken back", async () => {
    const w = await workspace();
    const first = await imported(w.member, V1);
    const { id } = await ready(w.member, V1);
    let starting: Promise<LightMyRequestResponse> | undefined;
    const slow = before("SET taken_back_at =", async () => {
      starting = w.member.call("POST", `/api/imports/${id}/start`, {});
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(await takeBack(slow, first, asker(w.member))).toMatchObject({ pages: 3 });
    const refusal = await starting!;
    expect(refusal.statusCode).toBe(409);
    expect(json(refusal)["error"]).toMatch(/taken back just now/);
    // Started again, it makes them all anew.
    await start(w.member, id);
    expect(sorted(await titles(w.id, false))).toEqual(ALL);
  });

  it("leaves in the trash a page restored since and then trashed by hand", async () => {
    const w = await workspace();
    await taken(w.member, await imported(w.member, { "A.md": "# A", "B.md": "# B" }));
    for (const t of ["A", "B"]) await restore(w.member, (await page(w.id, t)).id);
    await trash(w.member, (await page(w.id, "A")).id);
    await imported(w.member, { "A.md": "# A", "B.md": "# B" });
    expect((await pagesOf(w.id)).map((p) => [p.title, p.trashed !== null])).toEqual([["A", true], ["B", false]]);
  });

  it("does all of it or nothing when the server goes down on the way", async () => {
    const w = await workspace();
    const id = await imported(w.member, V1);
    const dying = before("SET taken_back_at =", () => Promise.reject(new Error("gone")));
    await expect(takeBack(dying, id, asker(w.member))).rejects.toThrow("gone");
    expect(await titles(w.id, true)).toEqual([]);
    expect(await look(w.member, id)).toMatchObject({ stayed: 0, trashed: 0 });
    expect(await taken(w.member, id)).toMatchObject({ pages: 3 });
  });

  it("doesn't name a page someone else took into their Private section", async () => {
    const w = await workspace();
    const id = await imported(w.member, { "A.md": "# A", "B.md": "# B" });
    await op(w.member, "PATCH", "page", (await page(w.id, "A")).id, { scope: "private" });
    const owner = await signedIn("owner", w.id);
    expect(await lookBack(pool, (await loadJob(pool, id))!, { userId: owner.userId, role: "owner" })).toMatchObject({ goes: { pages: 1 }, stayed: 1, stays: [] });
    expect((await look(w.member, id)).stays.map((s) => s.title)).toEqual(["A"]);
    expect(await taken(owner, id)).toMatchObject({ pages: 1, stayed: 1 });
  });

  it("names no more than fifty, what was changed first, and counts them all", async () => {
    const w = await workspace();
    const many = Object.fromEntries(Array.from({ length: 52 }, (_, i) => [`N${String(i).padStart(2, "0")}.md`, `# N${String(i).padStart(2, "0")}`]));
    const id = await imported(w.member, { "In/index.md": "# In", "In/a.md": "# Zed", ...many });
    await op(w.other, "PATCH", "page", (await page(w.id, "Zed")).id, { icon: "🚀" });
    expect((await look(w.member, id)).stays.map((s) => s.title)).toEqual(["Zed", "In"]);
    await pool.query("UPDATE app.page SET icon = 'x' WHERE workspace_id = $1 AND title LIKE 'N%'", [w.id]);
    const seen = await look(w.member, id);
    expect(seen.stayed).toBe(54);
    expect(seen.stays).toHaveLength(50);
    expect(seen.stays.every((s) => s.why === "place")).toBe(true);
  });

  it("forgets what was made with the job's record, and keeps none for a page's own sake", async () => {
    const w = await workspace();
    const id = await imported(w.member, { "A.md": "# A" });
    await pool.query("DELETE FROM app.import_job WHERE id = $1", [id]);
    expect((await pool.query("SELECT 1 FROM app.import_made WHERE job_id = $1", [id])).rows).toEqual([]);
    await refused(w.member, id, /not found/, 404);
  });

  it("waits for a page's text being tidied at that moment, and neither stops the other", async () => {
    const w = await workspace();
    const id = await imported(w.member, { "A.md": "# A", "B.md": "# B" });
    const { id: a } = await page(w.id, "A");
    const [epoch, stored] = [await acquire(pool, a), (await storedBody(pool, a))![0]!];
    let taking: Promise<unknown> | undefined;
    // As the page service does it: it changes the text's row twice, and the second time Postgres locks its page too.
    const slow = before("SET snapshot = $2", async () => {
      taking = takeBack(pool, id, asker(w.member));
      taking.catch(() => {});
      await expect.poll(async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rowCount, { timeout: 10_000 }).toBeGreaterThan(0);
    });
    await compact(slow, a, epoch, () => stored);
    expect(await taking!).toMatchObject({ pages: 2, stayed: 0 });
    expect(await titles(w.id, true)).toEqual(["A", "B"]);
  }, 20_000);

  it("sees a page's first words, saved while it takes hold of the pages, and keeps them out of the trash", async () => {
    const w = await workspace();
    const id = await imported(w.member, V1);
    const [{ id: ada }, { id: plan }] = [await page(w.id, "Ada"), await page(w.id, "Plan")];
    const words = (await storedBody(pool, plan))![0]!;
    const service = await pool.connect();
    let letGo: Promise<unknown> = Promise.resolve();
    try {
      // Made after it decided what goes, and in use: it waits, then sees the words.
      const busy = before("SELECT 1 FROM app.page WHERE id = ANY", async () => {
        await pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2)", [ada, words]);
        await service.query("BEGIN");
        await service.query("SELECT 1 FROM page_bodies.page_body WHERE page_id = $1 FOR UPDATE", [ada]);
        letGo = new Promise((r) => setTimeout(r, 100)).then(() => service.query("COMMIT"));
      });
      expect(await takeBack(busy, id, asker(w.member))).toMatchObject({ pages: 2, stayed: 2 });
    } finally {
      await letGo;
      service.release(true);
    }
    // Ada's table stays with her words, and so does the page that holds it.
    expect(sorted(await titles(w.id, true))).toEqual(["Books", "Dune", "Emma", "Plan", "Welcome"]);
  });
});
