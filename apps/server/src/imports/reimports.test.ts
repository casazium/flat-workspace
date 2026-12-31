import * as Y from "yjs";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { testDatabase } from "@workspace/db/testing";
import { BODY, decodeDoc, encodeDoc, replaceBody, yDocToDoc } from "@workspace/editor";
import { inlineHost } from "@workspace/import/testing/host";
import { memberAccess } from "@workspace/sync/access";
import { PageSocket, TEST_BACKOFF } from "@workspace/sync/client";
import { startPageServer, type PageServer } from "@workspace/sync/server";
import { DEV_SECRET, issueToken } from "@workspace/tokens";
import fc from "fast-check";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.ts";
import { DiskFiles } from "../attachments/files.ts";
import { createInvite, ensureWorkspace } from "../invites.ts";
import { memoryTransport } from "../mail.ts";
import { syncBodies, type Bodies } from "./bodies.ts";
import { bodyHashNow, loadEarlier, recordKey, recordScope, storedBody } from "./earlier.ts";
import { loadJob } from "./jobs.ts";
import { bodyHashOf } from "./plan.ts";
import { RawFiles } from "./raw.ts";
import { ImportRunner } from "./runner.ts";
import { writeJob } from "./write.ts";
import { applyUpload } from "../upload/apply.ts";
import { hashOp, type Op } from "../upload/parse.ts";
import { deleteForGood, lookAtPage } from "../trash/trash.ts";

/**
 * Re-imports (M4 PR 4; docs/design/m4-import.md, "Re-imports"; decision 0063): an export imported again updates
 * what it changed and adds what's new, through the page service for bodies and with the member's own access for the
 * rest, and never overwrites what was changed in the workspace since.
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
  root = await mkdtemp(join(tmpdir(), "fw-reimports-"));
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
async function signedIn(role: "owner" | "member", workspace: string): Promise<Browser> {
  const n = ++count;
  const email = `reimport${n}@example.test`;
  const jar = new Map<string, string>();
  const call: Call = async (method, url, payload, extra = {}) => {
    const headers: Record<string, string> = { "x-real-ip": `10.8.${Math.floor(n / 250)}.${n % 250}`, origin: ORIGIN, "x-workspace-id": workspace, ...extra };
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
  expect((await call("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Reimporter ${n}` })).statusCode).toBe(200);
  const userId = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  return { call, userId };
}

type W = { id: string; member: Browser; other: Browser };
async function workspace(): Promise<W> {
  const id = `w_reimport_${++wsN}`;
  await ensureWorkspace(pool, id, `Reimports ${wsN}`);
  return { id, member: await signedIn("member", id), other: await signedIn("member", id) };
}

type Files = Record<string, string>;
const json = <T = Record<string, any>>(res: LightMyRequestResponse): T => res.json() as T;

/** Uploads `export` under `key` and reads it; returns the job and its preview. */
async function ready(b: Browser, exported: Files, key = "Export", destination: "top" | "private" | { parentId: string } = "top"): Promise<{ id: string; preview: Record<string, any> }> {
  const made = await b.call("POST", "/api/imports", { sourceKey: key, ...(typeof destination === "string" ? { destination } : { destination: "page", ...destination }) });
  expect(made.statusCode, made.body).toBe(201);
  const id = json<{ id: string }>(made).id;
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
/** Starts a ready job with `body` and runs it; returns the finished job's view. */
async function start(b: Browser, id: string, body: object = {}): Promise<Record<string, any>> {
  const started = await b.call("POST", `/api/imports/${id}/start`, body);
  expect(started.statusCode, started.body).toBe(200);
  await runner.kick();
  const view = json(await b.call("GET", `/api/imports/${id}`));
  expect(view["state"], JSON.stringify(view["problem"])).toBe("done");
  return view;
}
const imported = async (b: Browser, exported: Files, body: object = {}, key = "Export") => start(b, (await ready(b, exported, key)).id, body);

const pagesOf = async (workspaceId: string) =>
  (
    await pool.query<{ id: string; parent_id: string | null; title: string; kind: string; trashed: boolean }>(
      `SELECT id, parent_id, title, kind, trashed_at IS NOT NULL AS trashed FROM app.page WHERE workspace_id = $1 ORDER BY sort_key COLLATE "C", id`,
      [workspaceId],
    )
  ).rows;
const page = async (workspaceId: string, title: string) => (await pagesOf(workspaceId)).find((p) => p.title === title)!;
/** A page's body as text, a line a block, with every update the page service saved. */
async function textOf(pageId: string): Promise<string> {
  const [snapshot, ...updates] = (await storedBody(pool, pageId))!;
  const doc = yDocToDoc(decodeDoc(snapshot!, ...updates));
  return doc.textBetween(0, doc.content.size, "\n");
}
const bodyNow = async (pageId: string) => {
  const body = await pool.query<{ snapshot: Buffer }>("SELECT snapshot FROM page_bodies.page_body WHERE page_id = $1", [pageId]);
  return body.rows[0] === undefined ? null : (yDocToDoc(decodeDoc(new Uint8Array(body.rows[0].snapshot))).toJSON() as { type: string });
};
const cellsOf = async (databaseId: string) => {
  const found = await pool.query<{ title: string; cells: Record<string, unknown> }>(
    `SELECT p.title, v.cells FROM app.row_values v JOIN app.page p ON p.id = v.id WHERE v.database_id = $1 ORDER BY p.sort_key COLLATE "C"`,
    [databaseId],
  );
  const props = await pool.query<{ property: { id: string; name: string; options?: { id: string; name: string }[] } }>("SELECT property FROM app.database_property WHERE database_id = $1", [databaseId]);
  const byId = new Map(props.rows.map((p) => [p.property.id, p.property]));
  // Select and multi-select cells as their options' names, so a test reads what a person sees.
  const shown = (k: string, v: unknown) => {
    const options = byId.get(k)?.options;
    if (!options) return v;
    const name = (id: unknown) => options.find((o) => o.id === id)?.name ?? "?";
    return Array.isArray(v) ? v.map(name) : name(v);
  };
  return found.rows.map((r) => ({ title: r.title, ...Object.fromEntries(Object.entries(r.cells).map(([k, v]) => [byId.get(k)?.name ?? k, shown(k, v)])) }));
};

/** Edits a page's body as `b`, through the page service, as their editor would. */
async function editBody(b: Browser, pageId: string, text: string): Promise<void> {
  const socket = new PageSocket(sync.url, TEST_BACKOFF);
  try {
    const handle = socket.open(pageId, issueToken({ sub: b.userId, name: "Editor" }, { secret: DEV_SECRET }));
    await waitFor(() => handle.status === "open", "the page to open");
    replaceBody(handle.doc, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] }, "test");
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
/** Sets cells of a row as `b`, through an upload, as the table would. */
async function setCell(b: Browser, databaseId: string, rowTitle: string, column: string, value: unknown): Promise<void> {
  // The first of that name, as the table shows them.
  const row = (await pool.query<{ id: string }>('SELECT id FROM app.page WHERE parent_id = $1 AND title = $2 ORDER BY sort_key COLLATE "C", id', [databaseId, rowTitle])).rows[0]!;
  const prop = (await pool.query<{ id: string }>("SELECT id FROM app.database_property WHERE database_id = $1 AND property->>'name' = $2", [databaseId, column])).rows[0]!;
  const res = await b.call("POST", "/api/sync/upload", {
    installId: `test.${++count}`,
    ops: [{ op: "PATCH", table: "row_values", id: row.id, metadata: JSON.stringify({ opId: `o${++count}`, createdAt: Date.now(), props: [prop.id] }), data: { cells: JSON.stringify({ [prop.id]: value }) } }],
  });
  expect(res.statusCode, res.body).toBe(200);
  expect(res.json()).toEqual({ results: [expect.objectContaining({ status: "applied" })] });
}
/** Renames a page through the API, as the app does. */
async function rename(b: Browser, pageId: string, title: string): Promise<void> {
  const res = await b.call("POST", "/api/sync/upload", {
    installId: `test.${++count}`,
    ops: [{ op: "PATCH", table: "page", id: pageId, metadata: JSON.stringify({ opId: `o${++count}`, createdAt: Date.now() }), data: { title } }],
  });
  expect(res.json()).toEqual({ results: [expect.objectContaining({ status: "applied" })] });
}
const whys = (view: Record<string, any>): string[] => (view["result"]["left"] as { path: string; why: string }[]).map((l) => `${l.path}: ${l.why}`);

const V1: Files = {
  "Notes/index.md": "# Notes\n\nThe index.",
  "Notes/plan.md": "# Plan\n\nShip it.",
  "Notes/people.csv": "Name,Age,Team\nAda,36,Core\nGrace,45,Infra\nLinus,50,Core\n",
  // A second file at the top, so Notes isn't taken for the export's own folder and stripped.
  "Welcome.md": "# Welcome",
};

describe("positive", () => {
  it("does nothing for an export imported again unchanged, and says so", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const before = await pagesOf(w.id);
    const { id, preview } = await ready(w.member, V1);
    expect(preview["reimport"]).toEqual({ added: { pages: 0, databases: 0, rows: 0 }, changed: { pages: 0, rows: 0 }, unchanged: 4, edited: [], left: [] });
    // A table imported before keeps its columns as they were.
    expect(preview["databases"][0]).toMatchObject({ fixed: true });
    expect(preview["databases"][0]["columns"].map((c: { written?: string }) => c.written)).toEqual([undefined, "number", "text"]);
    const view = await start(w.member, id);
    expect(view["result"]).toMatchObject({ counts: { pages: 0, databases: 0, rows: 0, attachments: 0 }, updated: { pages: 0, rows: 0 }, unchanged: 4, left: [] });
    expect(await pagesOf(w.id)).toEqual(before);
  });

  it("replaces a changed page's body through the page service, renames it, and adds a new page beside", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    const v2 = { ...V1, "Notes/plan.md": "# Roadmap\n\nShip it twice.", "Notes/later.md": "# Later\n\nNew." };
    const { id, preview } = await ready(w.member, v2);
    expect(preview["reimport"]).toMatchObject({ added: { pages: 1 }, changed: { pages: 1, rows: 0 }, unchanged: 3, edited: [] });
    const view = await start(w.member, id);
    expect(view["result"]).toMatchObject({ counts: { pages: 1 }, updated: { pages: 1, rows: 0 }, unchanged: 3 });
    const after = await page(w.id, "Roadmap");
    expect(after.id).toBe(plan.id);
    expect(await textOf(plan.id)).toBe("Roadmap\nShip it twice.");
    expect((await page(w.id, "Later")).parent_id).toBe((await page(w.id, "Notes")).id);
    // The record moved on: importing the same again changes nothing more.
    const again = await imported(w.member, v2);
    expect(again["result"]).toMatchObject({ updated: { pages: 0, rows: 0 }, unchanged: 5 });
  });

  it("keeps what someone wrote offline in a paragraph the export only moved down", async () => {
    const w = await workspace();
    const at = (text: string) => ({ ...V1, "Notes/plan.md": text });
    await imported(w.member, at("# Plan\n\nShip it.\n\nThen rest."));
    const plan = (await page(w.id, "Plan")).id;
    const offline = decodeDoc(...(await storedBody(pool, plan))!);
    const lines = offline.getXmlFragment(BODY).toArray() as Y.XmlElement[];
    const ship = lines.find((l) => l.toString().includes("Ship it."))!.get(0) as Y.XmlText;
    ship.insert(ship.length, " On Friday.");
    const second = await imported(w.member, at("# Plan\n\nA new first line.\n\nShip it.\n\nThen rest."));
    expect(whys(second)).toEqual([]);
    const socket = new PageSocket(sync.url, TEST_BACKOFF);
    try {
      const handle = socket.open(plan, issueToken({ sub: w.other.userId, name: "Editor" }, { secret: DEV_SECRET }));
      await waitFor(() => handle.status === "open", "the page to open");
      Y.applyUpdate(handle.doc, Y.encodeStateAsUpdate(offline));
      await waitFor(() => handle.saved, "the offline words to be saved");
    } finally {
      socket.destroy();
    }
    expect((await textOf(plan)).split("\n").slice(-3)).toEqual(["A new first line.", "Ship it. On Friday.", "Then rest."]);
  });

  it("keeps them too when the re-import is undone from the page's history, and when that is undone", async () => {
    const w = await workspace();
    const at = (text: string) => ({ ...V1, "Notes/plan.md": text });
    await imported(w.member, at("# Plan\n\nShip it.\n\nThen rest."));
    await imported(w.member, at("# Plan\n\nA new first line.\n\nShip it.\n\nThen rest."));
    const plan = (await page(w.id, "Plan")).id;
    /** Words written offline in "Ship it." and "Then rest." before the newest version is put back, sent after. */
    const undo = async (words: string) => {
      const offline = decodeDoc(...(await storedBody(pool, plan))!);
      for (const line of ["Ship it.", "Then rest."]) {
        const text = (offline.getXmlFragment(BODY).toArray() as Y.XmlElement[]).find((l) => l.toString().includes(line))!.get(0) as Y.XmlText;
        text.insert(text.length, words);
      }
      const { versions } = json<{ versions: { id: string }[] }>(await w.member.call("GET", `/api/pages/${plan}/history`));
      const res = await w.member.call("POST", `/api/pages/${plan}/history/${versions[0]!.id}/restore`, {});
      expect(json(res)).toEqual({ outcome: "restored" });
      const socket = new PageSocket(sync.url, TEST_BACKOFF);
      try {
        const handle = socket.open(plan, issueToken({ sub: w.other.userId, name: "Editor" }, { secret: DEV_SECRET }));
        await waitFor(() => handle.status === "open", "the page to open");
        Y.applyUpdate(handle.doc, Y.encodeStateAsUpdate(offline));
        await waitFor(() => handle.saved, "the offline words to be saved");
      } finally {
        socket.destroy();
      }
      return (await textOf(plan)).split("\n").filter((line) => line !== "");
    };
    expect(await undo(" One.")).toEqual(["Plan", "Ship it. One.", "Then rest. One."]);
    expect(await undo(" Two.")).toEqual(["Plan", "A new first line.", "Ship it. Two.", "Then rest. Two."]);
  });

  it("updates a table's changed cells, matches moved rows by title, adds new rows and keeps rows gone from the export", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const people = await page(w.id, "people");
    const rowIds = (await pagesOf(w.id)).filter((p) => p.parent_id === people.id).map((p) => p.id);
    // Linus moved to the top, Grace is gone, Ada's age changed, and Margaret is new.
    const v2 = { ...V1, "Notes/people.csv": "Name,Age,Team\nLinus,50,Core\nAda,37,Core\nMargaret,33,Apollo\n" };
    const view = await imported(w.member, v2);
    expect(view["result"]).toMatchObject({ counts: { rows: 1 }, updated: { rows: 1 } });
    expect(whys(view)).toContain("Notes/people.csv: the row Grace is no longer in the export; it's kept");
    const rows = await cellsOf(people.id);
    expect(rows).toEqual([
      { title: "Ada", Age: 37, Team: "Core" },
      { title: "Grace", Age: 45, Team: "Infra" },
      { title: "Linus", Age: 50, Team: "Core" },
      { title: "Margaret", Age: 33, Team: "Apollo" },
    ]);
    // The same rows, not copies.
    const after = (await pagesOf(w.id)).filter((p) => p.parent_id === people.id).map((p) => p.id);
    expect(after.slice(0, 3)).toEqual(rowIds);
  });

  it("adds a column new in the export, read as chosen, after the database's last one", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const people = await page(w.id, "people");
    const v2 = { ...V1, "Notes/people.csv": "Name,Age,Team,Joined\nAda,36,Core,2020-01-02\nGrace,45,Infra,2021-03-04\nLinus,50,Core,2019-05-06\n" };
    const { id, preview } = await ready(w.member, v2);
    const joined = preview["databases"][0]["columns"].find((c: { name: string }) => c.name === "Joined");
    expect(joined.written).toBeUndefined();
    const view = await start(w.member, id, { databases: { [preview["databases"][0]["id"]]: { columns: { [joined.index]: "text" } } } });
    expect(view["result"]["updated"]).toEqual({ pages: 0, rows: 3 });
    expect((await cellsOf(people.id)).map((r) => (r as Record<string, unknown>)["Joined"])).toEqual(["2020-01-02", "2021-03-04", "2019-05-06"]);
    const positions = await pool.query<{ name: string }>(`SELECT property->>'name' AS name FROM app.database_property WHERE database_id = $1 ORDER BY position COLLATE "C"`, [people.id]);
    expect(positions.rows.map((r) => r.name)).toEqual(["Age", "Team", "Joined"]);
  });

  it("imports a folder of pages sharing front matter as a database, and updates its rows' cells and bodies later", async () => {
    const w = await workspace();
    const folder: Files = {
      "Books/dune.md": "---\nauthor: Herbert\nyear: 1965\ntags: [classic, sf]\n---\n# Dune\n\nSand.",
      "Books/emma.md": "---\nauthor: Austen\nyear: 1815\ntags: [classic]\n---\n# Emma\n\nMatchmaking.",
      "Welcome.md": "# Welcome",
    };
    const { id, preview } = await ready(w.member, folder);
    expect(preview["databases"]).toHaveLength(1);
    expect(preview["databases"][0]).toMatchObject({ folder: true, name: "Books", rows: 2, choice: { as: "database" } });
    const view = await start(w.member, id);
    expect(view["result"]["counts"]).toMatchObject({ databases: 1, rows: 2, pages: 1 });
    const books = await page(w.id, "Books");
    expect(books.kind).toBe("database");
    expect(await cellsOf(books.id)).toEqual([
      { title: "Dune", author: "Herbert", year: 1965, tags: ["classic", "sf"] },
      { title: "Emma", author: "Austen", year: 1815, tags: ["classic"] },
    ]);
    const dune = await page(w.id, "Dune");
    expect(dune.kind).toBe("row");
    expect(await textOf(dune.id)).toBe("Dune\nSand.");
    const again = await imported(w.member, { ...folder, "Books/dune.md": "---\nauthor: F. Herbert\nyear: 1965\ntags: [sf, classic]\n---\n# Dune\n\nMore sand." });
    expect(again["result"]).toMatchObject({ updated: { pages: 1, rows: 1 }, unchanged: 2 });
    expect((await cellsOf(books.id))[0]).toEqual({ title: "Dune", author: "F. Herbert", year: 1965, tags: ["sf", "classic"] });
    expect(await textOf(dune.id)).toBe("Dune\nMore sand.");
  });

  it("imports a folder sharing front matter as pages when asked, and keeps it pages on a re-import", async () => {
    const w = await workspace();
    const folder: Files = { "Books/dune.md": "---\nauthor: Herbert\n---\n# Dune", "Books/emma.md": "---\nauthor: Austen\n---\n# Emma", "Welcome.md": "# Welcome" };
    const { id, preview } = await ready(w.member, folder);
    const view = await start(w.member, id, { databases: { [preview["databases"][0]["id"]]: { as: "pages" } } });
    expect(view["result"]["counts"]).toMatchObject({ pages: 4, databases: 0 });
    expect((await page(w.id, "Books")).kind).toBe("page");
    const second = await ready(w.member, folder);
    expect(second.preview["databases"][0]).toMatchObject({ folder: true, fixed: true, choice: { as: "pages" } });
  });

  it("imports a page edited here since beside it, when asked, and leaves the edited one alone", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    await editBody(w.other, plan.id, "Edited here.");
    const { id, preview } = await ready(w.member, { ...V1, "Notes/plan.md": "# Plan\n\nShip it later." });
    expect(preview["reimport"]).toMatchObject({ changed: { pages: 0 }, edited: [{ path: "Notes/plan.md", title: "Plan" }] });
    const view = await start(w.member, id, { beside: ["Notes/plan.md"] });
    expect(view["result"]).toMatchObject({ counts: { pages: 1 }, updated: { pages: 0 } });
    expect(await textOf(plan.id)).toBe("Edited here.");
    const beside = await page(w.id, "Plan (imported again)");
    expect(beside.parent_id).toBe(plan.parent_id);
    expect(await textOf(beside.id)).toBe("Plan\nShip it later.");
  });
});

describe("negative", () => {
  it("never shows another member's Private import under the same name, nor replaces its records", async () => {
    const w = await workspace();
    const privateKey = recordKey("Export", "private", w.member.userId);
    await start(w.member, (await ready(w.member, V1, "Export", "private")).id);
    const recordsOf = async (key: string) => (await pool.query<{ path: string; page_id: string }>("SELECT path, page_id FROM app.import_item WHERE workspace_id = $1 AND source_key = $2 ORDER BY path", [w.id, key])).rows;
    const mine = await recordsOf(privateKey);
    expect(mine.length).toBeGreaterThan(0);
    expect(await recordsOf("Export")).toEqual([]);
    const theirFiles = { "Welcome.md": "# Welcome", "Notes/plan.md": "# Plan\n\nTheirs.", "Notes/people.csv": "Name,Age\nZed,1\n" };
    const theirs = await ready(w.other, theirFiles, "Export");
    // Nothing of the Private import reaches the other member: no re-import, no paths, no row titles.
    expect(theirs.preview["reimport"]).toBeUndefined();
    expect(JSON.stringify(theirs.preview)).not.toMatch(/Grace|Linus|index\.md/);
    expect(Object.keys((await loadEarlier(pool, w.id, "Export", w.other.userId)).items)).toEqual([]);
    // Even read under the Private key, someone else's records stay out of sight.
    expect(Object.keys((await loadEarlier(pool, w.id, privateKey, w.other.userId)).items)).toEqual([]);
    await start(w.other, theirs.id);
    // They keep records of their own for every file, rows included, and none of the first member's.
    const after = await loadEarlier(pool, w.id, "Export", w.other.userId);
    expect(Object.keys(after.items).sort()).toEqual(expect.arrayContaining(["Notes/people.csv", "Notes/plan.md", "Welcome.md"]));
    // Titles and cells, not ids: a random id can spell anyone's name.
    const rows = Object.values(after.rows).flat().map((r) => ({ title: r.title, cells: Object.values(r.cells) }));
    expect(rows).toEqual([{ title: "Zed", cells: [1] }]);
    // So their next import of it is a re-import, and makes no second copy of anything.
    const pages = async () => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM app.page WHERE workspace_id = $1 AND scope = 'workspace'", [w.id])).rows[0]!.n;
    const made = await pages();
    const again = await ready(w.other, theirFiles, "Export");
    expect(again.preview["reimport"]).toBeDefined();
    await start(w.other, again.id);
    expect(await pages()).toBe(made);
    // The first member's records still point at their Private pages, and their re-import finds them.
    expect(await recordsOf(privateKey)).toEqual(mine);
    const mineAgain = await ready(w.member, V1, "Export", "private");
    // Planned against their own records, not the other member's: the same export adds nothing.
    expect(mineAgain.preview["reimport"]["added"]).toEqual({ pages: 0, databases: 0, rows: 0 });
    const seen = (await loadEarlier(pool, w.id, privateKey, w.member.userId)).items;
    expect(Object.fromEntries(mine.map((r) => [r.path, seen[r.path]?.pageId]))).toEqual(Object.fromEntries(mine.map((r) => [r.path, r.page_id])));
    const privatePages = async () => (await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM app.page WHERE workspace_id = $1 AND scope = 'private'", [w.id])).rows[0]!.n;
    const kept = await privatePages();
    await start(w.member, mineAgain.id);
    expect(await privatePages()).toBe(kept);
    expect(await recordsOf(privateKey)).toEqual(mine);
  });

  it("leaves the record of a page moved into someone's Private section since out of another member's re-import", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    await pool.query("UPDATE app.page SET scope = 'private', owner_id = $2 WHERE id = $1", [plan.id, w.member.userId]);
    const theirs = await ready(w.other, V1, "Export");
    expect(JSON.stringify(theirs.preview["reimport"] ?? {})).not.toMatch(/plan\.md/);
    expect(Object.keys((await loadEarlier(pool, w.id, "Export", w.other.userId)).items)).not.toContain("Notes/plan.md");
    await start(w.other, theirs.id);
    const record = await pool.query<{ page_id: string }>("SELECT page_id FROM app.import_item WHERE workspace_id = $1 AND source_key = 'Export' AND path = 'Notes/plan.md'", [w.id]);
    expect(record.rows).toEqual([{ page_id: plan.id }]);
  });

  it("keys an import under a page by that page's section, as it stands, and a page that's gone as the workspace's", async () => {
    const w = await workspace();
    await start(w.member, (await ready(w.member, V1, "Export", "private")).id);
    const own = (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1 AND scope = 'private' AND parent_id IS NULL LIMIT 1", [w.id])).rows[0]!.id;
    await imported(w.other, { "Welcome.md": "# Welcome" }, {}, "Shared");
    const shared = (await pool.query<{ id: string }>("SELECT id FROM app.page WHERE workspace_id = $1 AND scope = 'workspace' LIMIT 1", [w.id])).rows[0]!.id;
    expect(await recordScope(pool, { destination: "page", parentId: own })).toBe("private");
    expect(await recordScope(pool, { destination: "page", parentId: shared })).toBe("workspace");
    expect(await recordScope(pool, { destination: "page", parentId: "p_gone" })).toBe("workspace");
    expect(await recordScope(pool, { destination: "page", parentId: null })).toBe("workspace");
    expect([await recordScope(pool, { destination: "private", parentId: null }), await recordScope(pool, { destination: "top", parentId: null })]).toEqual(["private", "workspace"]);
    expect([recordKey("E", "workspace", "u"), recordKey("E", "private", "u"), recordKey("E", "private", null)]).toEqual(["E", "E\u001fprivate\u001fu", "E\u001fprivate\u001f"]);
  });

  it("refuses an export's name with control characters in it", async () => {
    const w = await workspace();
    for (const sourceKey of ["Ex\u001fport", "Tab\there", "Bell\u0007", "Del\u007f"]) {
      const made = await w.member.call("POST", "/api/imports", { destination: "top", sourceKey });
      expect(made.statusCode, sourceKey).toBe(400);
      expect(made.body).toMatch(/control characters/);
    }
  });
  it("leaves a page edited here since as it is, title and all, and says so", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    await editBody(w.other, plan.id, "Edited here.");
    const view = await imported(w.member, { ...V1, "Notes/plan.md": "# Renamed\n\nShip it later." });
    expect(whys(view)).toContain("Notes/plan.md: it was changed here and in the export; it's left as it is");
    expect(view["result"]["updated"]).toEqual({ pages: 0, rows: 0 });
    expect((await page(w.id, "Plan")).id).toBe(plan.id);
    expect(await textOf(plan.id)).toBe("Edited here.");
    // Still seen as edited the next time.
    const next = await ready(w.member, { ...V1, "Notes/plan.md": "# Renamed\n\nShip it later." });
    expect(next.preview["reimport"]["edited"]).toEqual([{ path: "Notes/plan.md", title: "Renamed" }]);
  });

  it("keeps the name a page was given here: said only when the export renamed it too", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    await rename(w.other, plan.id, "Our plan");
    const second = await imported(w.member, { ...V1, "Notes/plan.md": "# Plan\n\nShip it later." });
    expect(second["result"]).toMatchObject({ updated: { pages: 1 }, left: [] });
    expect((await page(w.id, "Our plan")).id).toBe(plan.id);
    expect(await textOf(plan.id)).toBe("Plan\nShip it later.");
    const roadmap = { ...V1, "Notes/plan.md": "# Roadmap\n\nShip it never." };
    const { id, preview } = await ready(w.member, roadmap);
    expect(preview["reimport"]["left"]).toEqual([{ path: "Notes/plan.md", what: "page", why: "its name here differs from the one in the export; it's kept as it is here" }]);
    const third = await start(w.member, id);
    expect(whys(third)).toEqual(["Notes/plan.md: its name here differs from the one in the export; it's kept as it is here"]);
    expect((await page(w.id, "Our plan")).id).toBe(plan.id);
    // Given its imported name back, it follows the export again.
    await rename(w.other, plan.id, "Roadmap");
    await imported(w.member, { ...V1, "Notes/plan.md": "# Atlas\n\nShip it." });
    expect((await page(w.id, "Atlas")).id).toBe(plan.id);
  });

  it("says once that a page renamed and edited here is left alone, and names it as it is here in the result", async () => {
    const w = await workspace();
    const files = { "Plan.md": "# Plan\n\nOne.", "Other.md": "# Other" };
    await imported(w.member, files);
    const plan = await page(w.id, "Plan");
    await rename(w.other, plan.id, "Our plan");
    const second = await imported(w.member, { ...files, "Plan.md": "# Plan\n\nTwo." });
    expect((second["result"]["top"] as { title: string }[]).map((t) => t.title).sort()).toEqual(["Other", "Our plan"]);
    await editBody(w.other, plan.id, "Mine.");
    const { id, preview } = await ready(w.member, { ...files, "Plan.md": "# Roadmap\n\nThree." });
    expect(preview["reimport"]).toMatchObject({ left: [], edited: [{ path: "Plan.md" }] });
    expect(whys(await start(w.member, id))).toEqual(["Plan.md: it was changed here and in the export; it's left as it is"]);
  });

  it.each([["Mine", ["Notes/plan.md: its name here differs from the one in the export; it's kept as it is here"]], ["Roadmap", []]])("keeps a name given here while the import is running, after it was planned: %s", async (given, said) => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    const { id } = await ready(w.member, { ...V1, "Notes/plan.md": "# Roadmap\n\nShip it later." });
    // Renamed as its body is replaced: past the plan, before the batch is written.
    const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>;
    let renamed = false;
    const spy = vi.spyOn(pool, "query").mockImplementation((async (...args: unknown[]) => {
      if (!renamed && typeof args[0] === "string" && args[0].startsWith("SELECT id, title FROM app.page WHERE id = ANY")) {
        renamed = true;
        await query("UPDATE app.page SET title = $2 WHERE id = $1", [plan.id, given]);
      }
      return query(...args);
    }) as never);
    const view = await start(w.member, id).finally(() => spy.mockRestore());
    expect(renamed).toBe(true);
    expect(whys(view)).toEqual(said);
    expect((await page(w.id, given)).id).toBe(plan.id);
    expect(await textOf(plan.id)).toBe("Roadmap\nShip it later.");
  });

  it("keeps a cell changed here and in the export, and writes the row's other changes", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const people = await page(w.id, "people");
    await setCell(w.other, people.id, "Ada", "Age", 40);
    const view = await imported(w.member, { ...V1, "Notes/people.csv": "Name,Age,Team\nAda,37,Apollo\nGrace,45,Infra\nLinus,50,Core\n" });
    expect(whys(view)).toContain("Notes/people.csv: Age of Ada was changed here and in the export; it's kept as it is here");
    expect((await cellsOf(people.id))[0]).toEqual({ title: "Ada", Age: 40, Team: "Apollo" });
  });

  it("refuses choices a re-import can't take", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    await imported(w.member, { "Books/a.md": "---\nk: 1\n---\n# A", "Books/b.md": "---\nk: 2\n---\n# B", "Welcome.md": "# Welcome" }, {}, "Folder");
    const { id, preview } = await ready(w.member, { ...V1, "Notes/plan.md": "# Plan\n\nChanged." });
    const table = preview["databases"][0];
    const tries: [object, RegExp][] = [
      [{ beside: ["Notes/plan.md"] }, /isn't a page changed both here and in the export/],
      [{ beside: "Notes/plan.md" }, /beside/],
      [{ databases: { [table.id]: { columns: { 1: "text" } } } }, /is read as it was then/],
      [{ databases: { [table.id]: { title: 2 } } }, /row titles come from the column they came from before/],
      [{ databases: { [table.id]: { as: "pages" } } }, /is a table/],
    ];
    for (const [body, error] of tries) {
      const res = await w.member.call("POST", `/api/imports/${id}/start`, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(json(res)["error"]).toMatch(error);
    }
    expect((await w.member.call("POST", `/api/imports/${id}/cancel`, {})).statusCode).toBe(200);
    const folder = await ready(w.member, { "Books/a.md": "---\nk: 1\n---\n# A", "Books/b.md": "---\nk: 2\n---\n# B", "Welcome.md": "# Welcome" }, "Folder");
    const fid = folder.preview["databases"][0]["id"];
    for (const [body, error] of [
      [{ databases: { [fid]: { as: "pages" } } }, /stays that way/],
      [{ databases: { [fid]: { as: "both" } } }, /"database" or "pages"/],
      [{ databases: { [fid]: { title: 0 } } }, /titled by their pages/],
    ] as [object, RegExp][]) {
      const res = await w.member.call("POST", `/api/imports/${folder.id}/start`, body);
      expect(res.statusCode).toBe(400);
      expect(json(res)["error"]).toMatch(error);
    }
  });

  it("reports a page it couldn't update when the page service is away, and leaves its title", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    const { id } = await ready(w.member, { ...V1, "Notes/plan.md": "# Renamed\n\nChanged." });
    // Started where no runner takes it, and run by hand with a page service nobody answers at.
    target = () => manual;
    try {
      expect((await w.member.call("POST", `/api/imports/${id}/start`, {})).statusCode).toBe(200);
    } finally {
      target = () => app;
    }
    const away = syncBodies({ url: "ws://127.0.0.1:9", secret: DEV_SECRET, timeoutMs: 300 });
    const job = (await loadJob(pool, id))!;
    expect(job.state).toBe("writing");
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, bodies: away }, job);
    const view = json(await w.member.call("GET", `/api/imports/${id}`));
    expect(view["state"]).toBe("done");
    expect(whys(view).some((l) => l.startsWith("Notes/plan.md: it couldn't be updated: "))).toBe(true);
    expect((await page(w.id, "Plan")).id).toBe(plan.id);
    expect(await textOf(plan.id)).toBe("Plan\nShip it.");
  });

  it("leaves what's in the trash, or was a page and is now a table, where it is", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [plan.id]);
    const view = await imported(w.member, { ...V1, "Notes/plan.md": "# Plan\n\nChanged." });
    expect(whys(view)).toContain("Notes/plan.md: it's in the trash; it's left there");
    expect(await textOf(plan.id)).toBe("Plan\nShip it.");
  });

  it("refuses a body replacement the member can no longer make", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    const expected = await bodyHashNow(pool, plan.id);
    // Someone not in the workspace: the page service refuses them.
    const outsider = await workspace();
    const doc = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }] };
    const result = await bodies.replace({ pageId: plan.id, userId: outsider.member.userId, expected, doc, hash: bodyHashOf(doc) });
    expect(result.outcome).toBe("refused");
    expect(await textOf(plan.id)).toBe("Plan\nShip it.");
  });
});

describe("edge cases", () => {
  it("says the same body is already there, and that a body with no record of what was written was edited", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    const now = (await bodyHashNow(pool, plan.id))!;
    const doc = (await bodyNow(plan.id))!;
    expect(bodyHashOf(doc)).toBe(now);
    expect((await bodies.replace({ pageId: plan.id, userId: w.member.userId, expected: "x", doc, hash: now })).outcome).toBe("same");
    const other = { type: "doc", content: [{ type: "paragraph" }] };
    expect((await bodies.replace({ pageId: plan.id, userId: w.member.userId, expected: null, doc: other, hash: bodyHashOf(other) })).outcome).toBe("edited");
    expect(await bodyHashNow(pool, "pg_none_at_all_0000000")).toBeNull();
  });

  it("sees an edit the page service folds into the body just as it is read", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    const asImported = await bodyHashNow(pool, plan.id);
    // An edit, saved and not yet folded in.
    const [snapshot] = (await storedBody(pool, plan.id))!;
    const ydoc = decodeDoc(snapshot!);
    replaceBody(ydoc, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Edited here" }] }] });
    await pool.query("INSERT INTO page_bodies.page_update (page_id, update) VALUES ($1, $2)", [plan.id, Buffer.from(encodeDoc(ydoc))]);
    const edited = await bodyHashNow(pool, plan.id);
    expect(edited).not.toBe(asImported);
    /** Folded in right after the first statement that reads the body. */
    let folds = 0;
    const reading = {
      query: async (text: string, values: unknown[]) => {
        const found = await pool.query(text, values);
        if (folds++ === 0) {
          await pool.query("WITH gone AS (DELETE FROM page_bodies.page_update WHERE page_id = $1) UPDATE page_bodies.page_body SET snapshot = $2 WHERE page_id = $1", [plan.id, Buffer.from(encodeDoc(ydoc))]);
        }
        return found;
      },
    } as unknown as typeof pool;
    expect(await bodyHashNow(reading, plan.id)).toBe(edited);
    expect((await storedBody(pool, plan.id))!).toHaveLength(1);
    expect(await bodyHashNow(pool, plan.id)).toBe(edited);
  });

  it("keeps a column deleted here out, and leaves one retyped here as it is", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const people = await page(w.id, "people");
    await pool.query(
      `UPDATE app.database_property SET property = jsonb_set(property, '{deletedAt}', '"2026-12-01T00:00:00.000Z"') WHERE database_id = $1 AND property->>'name' = 'Team'`,
      [people.id],
    );
    await pool.query(`UPDATE app.database_property SET property = jsonb_set(property, '{type}', '"text"') - 'format' WHERE database_id = $1 AND property->>'name' = 'Age'`, [people.id]);
    const v2 = { ...V1, "Notes/people.csv": "Name,Age,Team\nAda,99,Other\nGrace,45,Infra\nLinus,50,Core\n" };
    const view = await imported(w.member, v2);
    expect(whys(view)).toEqual(
      expect.arrayContaining([
        "Notes/people.csv: the column Team was deleted in the workspace; it's left out",
        "Notes/people.csv: the column Age was changed to another type in the workspace; its cells are left as they are",
      ]),
    );
    expect(view["result"]["updated"]).toEqual({ pages: 0, rows: 0 });
    const earlier = await loadEarlier(pool, w.id, "Export", w.member.userId);
    expect(earlier.items["Notes/people.csv"]!.columns!.columns.map((c) => c.name).sort()).toEqual(["Age", "Team"]);
  });

  it("reports a row deleted here, and everything gone from the export, and keeps them", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const people = await page(w.id, "people");
    await setCell(w.other, people.id, "Grace", "Age", 45);
    const grace = await page(w.id, "Grace");
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [grace.id]);
    const view = await imported(w.member, { ...V1, "Notes/people.csv": "Name,Age,Team\nAda,36,Core\nGrace,46,Infra\nLinus,50,Core\n" });
    expect(whys(view)).toContain("Notes/people.csv: the row Grace was moved to the trash in the workspace; it's left as it is");
    const empty = await imported(w.member, { "Other.md": "# Other" });
    expect(whys(empty)).toEqual(
      expect.arrayContaining(["Notes/index.md: it's no longer in the export; it's kept", "Notes/people.csv: it's no longer in the export; it's kept"]),
    );
    expect((await pagesOf(w.id)).filter((p) => p.title === "Plan")).toHaveLength(1);
  });

  it("reads earlier imports per export: another export's name starts afresh", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const other = await ready(w.member, V1, "Another export");
    expect(other.preview["reimport"]).toBeUndefined();
    expect(Object.keys((await loadEarlier(pool, w.id, "Another export", w.member.userId)).items)).toEqual([]);
    await start(w.member, other.id);
    expect((await pagesOf(w.id)).filter((p) => p.title === "Plan")).toHaveLength(2);
  });
});

/** The workspace as a member sees it: each page's place, title, kind and body, and each row's cells, by title. */
async function snapshot(workspaceId: string): Promise<unknown> {
  const pages = await pagesOf(workspaceId);
  const byId = new Map(pages.map((p) => [p.id, p]));
  const out: Record<string, unknown> = {};
  for (const p of pages) {
    const path = [];
    for (let at: typeof p | undefined = p; at !== undefined; at = at.parent_id === null ? undefined : byId.get(at.parent_id)) path.unshift(at.title);
    const cells = await pool.query<{ cells: Record<string, unknown> }>("SELECT cells FROM app.row_values WHERE id = $1", [p.id]);
    out[path.join("/")] = { kind: p.kind, trashed: p.trashed, body: (await bodyNow(p.id)) === null ? null : await textOf(p.id), cells: cells.rows[0]?.cells ?? null };
  }
  return out;
}

// Small exports: Markdown pages in a folder, and a table, with words that may repeat across files and rows.
const word = fc.constantFrom("alpha", "beta", "gamma", "delta", "Ada", "Grace", "x");
const exportOf = fc
  .record({
    pages: fc.uniqueArray(fc.record({ name: fc.constantFrom("a", "b", "c", "d"), title: word, text: fc.array(word, { minLength: 1, maxLength: 4 }) }), { selector: (p) => p.name, maxLength: 4 }),
    rows: fc.array(fc.record({ name: word, n: fc.integer({ min: -5, max: 99 }) }), { maxLength: 5 }),
  })
  .map(({ pages, rows }): Files => {
    const files: Files = { "Top.md": "# Top" };
    for (const p of pages) files[`Folder/${p.name}.md`] = `# ${p.title}\n\n${p.text.join(" ")}`;
    if (rows.length > 0) files["Folder/table.csv"] = `Name,N\n${rows.map((r) => `${r.name},${r.n}`).join("\n")}\n`;
    return files;
  });

describe("edge cases", () => {
  it("leaves the workspace as it was when an export is imported again unchanged, whatever the export", async () => {
    await fc.assert(
      fc.asyncProperty(exportOf, async (exported) => {
        const w = await workspace();
        await imported(w.member, exported);
        const once = await snapshot(w.id);
        const again = await imported(w.member, exported);
        expect(again["result"]["counts"]).toEqual({ pages: 0, databases: 0, rows: 0, attachments: 0 });
        expect(again["result"]["updated"]).toEqual({ pages: 0, rows: 0 });
        expect(await snapshot(w.id)).toEqual(once);
      }),
      { numRuns: 8 },
    );
  });

  it("never overwrites a page edited or a cell changed here, whatever the export changes", async () => {
    await fc.assert(
      fc.asyncProperty(exportOf, exportOf, fc.boolean(), async (first, second, editCell) => {
        const w = await workspace();
        await imported(w.member, first);
        const pages = (await pagesOf(w.id)).filter((p) => p.kind === "page" && p.title !== "Top");
        const edited = pages[0];
        if (edited !== undefined) await editBody(w.other, edited.id, "Mine.");
        const table = (await pagesOf(w.id)).find((p) => p.kind === "database");
        const row = table === undefined ? undefined : (await pagesOf(w.id)).find((p) => p.parent_id === table.id);
        if (editCell && table !== undefined && row !== undefined) await setCell(w.other, table.id, row.title, "N", 1234);
        await imported(w.member, second);
        if (edited !== undefined) expect(await textOf(edited.id)).toBe("Mine.");
        if (editCell && table !== undefined && row !== undefined) {
          const cells = await pool.query<{ cells: Record<string, unknown> }>("SELECT cells FROM app.row_values WHERE id = $1", [row.id]);
          expect(Object.values(cells.rows[0]!.cells)).toContain(1234);
        }
      }),
      { numRuns: 8 },
    );
  });
});

/** Every attachment id a page's stored body names. */
async function filesOn(pageId: string): Promise<string[]> {
  const [snapshot, ...updates] = (await storedBody(pool, pageId))!;
  return [...JSON.stringify(yDocToDoc(decodeDoc(snapshot!, ...updates)).toJSON()).matchAll(/"attachmentId":"([^"]+)"/g)].map((m) => m[1]!);
}
const recorded = async (ids: readonly string[]) => (await pool.query("SELECT 1 FROM app.attachment WHERE id = ANY($1)", [ids])).rowCount;
const withFiles = (words: string, bytes = "%PDF-1.4 hello"): Files => ({ ...V1, "Notes/plan.md": `# Plan\n\n${words}\n\n[data](data.pdf)\n\n![pic](pic.png)`, "Notes/data.pdf": bytes, "Notes/pic.png": "PNG" });
/** Runs a re-import whose page service does `around` before and after each replacement. */
async function replacing(w: W, exported: Files, around: { before?: (id: string) => Promise<void>; after?: (id: string) => Promise<void> }): Promise<string> {
  const { id } = await ready(w.member, exported);
  const real = bodies.replace;
  bodies.replace = async (r) => {
    await around.before?.(id);
    const out = await real(r);
    await around.after?.(id);
    return out;
  };
  try {
    expect((await w.member.call("POST", `/api/imports/${id}/start`, {})).statusCode).toBe(200);
    await runner.kick();
  } finally {
    bodies.replace = real;
  }
  return id;
}
const cancel = (w: W) => async (id: string) => void expect((await w.member.call("POST", `/api/imports/${id}/cancel`, {})).statusCode).toBe(200);
const stateOf = async (id: string) => (await pool.query<{ state: string }>("SELECT state FROM app.import_job WHERE id = $1", [id])).rows[0]!.state;

describe("positive, a re-imported page's files (decision 0151)", () => {
  it("has them recorded by the time anyone can see the new page", async () => {
    const w = await workspace();
    await imported(w.member, withFiles("one"));
    const plan = (await page(w.id, "Plan")).id;
    const before = await filesOn(plan);
    let seen: (number | null)[] = [];
    const id = await replacing(w, withFiles("two"), {
      after: async () => {
        const now = await filesOn(plan);
        seen = [now.filter((f) => before.includes(f)).length, now.length, await recorded(now)];
      },
    });
    expect(seen).toEqual([0, 2, 2]);
    expect(await stateOf(id)).toBe("done");
    for (const f of await filesOn(plan)) expect((await w.member.call("GET", `/api/attachments/${f}/state`)).statusCode).toBe(200);
  });
});

describe("negative, a re-imported page's files (decision 0151)", () => {
  it("leaves a page whose files all open when the import is cancelled just after its body is replaced", async () => {
    const w = await workspace();
    await imported(w.member, withFiles("one"));
    const plan = (await page(w.id, "Plan")).id;
    const id = await replacing(w, withFiles("two"), { after: cancel(w) });
    expect(await stateOf(id)).toBe("cancelled");
    expect(await textOf(plan)).toContain("two");
    const now = await filesOn(plan);
    expect([now.length, await recorded(now)]).toEqual([2, 2]);
    for (const f of now) expect((await w.member.call("GET", `/api/attachments/${f}`)).statusCode).toBe(200);
    // The same export again finds nothing broken to mend.
    await imported(w.member, withFiles("two"));
    expect(await recorded(await filesOn(plan))).toBe((await filesOn(plan)).length);
  });

  it("leaves the old page and its files when the import is cancelled before anything is replaced", async () => {
    const w = await workspace();
    await imported(w.member, withFiles("one"));
    const plan = (await page(w.id, "Plan")).id;
    const [text, before] = [await textOf(plan), await filesOn(plan)];
    const real = files.receive.bind(files);
    const { id } = await ready(w.member, withFiles("two"));
    let cancelled = false;
    files.receive = async (...args) => {
      const got = await real(...args);
      if (!cancelled) ((cancelled = true), await cancel(w)(id));
      return got;
    };
    try {
      await w.member.call("POST", `/api/imports/${id}/start`, {});
      await runner.kick();
    } finally {
      files.receive = real;
    }
    expect([cancelled, await stateOf(id), await textOf(plan)]).toEqual([true, "cancelled", text]);
    expect(await filesOn(plan)).toEqual(before);
    expect(await recorded(before)).toBe(before.length);
    expect((await pool.query("SELECT 1 FROM app.attachment WHERE workspace_id = $1", [w.id])).rowCount).toBe(2);
  });
});

describe("edge cases, a re-imported page's files (decision 0151)", () => {
  it("carries on after the server stops between the page and its records, without counting its files twice", async () => {
    const w = await workspace();
    await imported(w.member, withFiles("one"));
    const plan = (await page(w.id, "Plan")).id;
    const { id } = await ready(w.member, withFiles("two", "%PDF-1.4 other bytes"));
    target = () => manual;
    try {
      expect((await w.member.call("POST", `/api/imports/${id}/start`, {})).statusCode).toBe(200);
    } finally {
      target = () => app;
    }
    // Run by hand, by a server that dies as the page service answers.
    const dying: Bodies = { ...bodies, replace: async (r) => (await bodies.replace(r), Promise.reject(new Error("the server stopped"))) };
    await expect(writeJob({ pool, raw, files, quotaBytes: QUOTA, bodies: dying }, (await loadJob(pool, id))!)).rejects.toThrow("the server stopped");
    const between = await filesOn(plan);
    expect(await recorded(between)).toBe(2);
    await writeJob({ pool, raw, files, quotaBytes: QUOTA, bodies }, (await loadJob(pool, id))!);
    expect(await stateOf(id)).toBe("done");
    expect(await filesOn(plan)).toEqual(between);
    expect((await pool.query("SELECT 1 FROM app.attachment WHERE workspace_id = $1", [w.id])).rowCount).toBe(4);
  });

  it("keeps the page as edited here, and its files, when the new body is refused", async () => {
    const w = await workspace();
    await imported(w.member, withFiles("one"));
    const plan = (await page(w.id, "Plan")).id;
    const before = await filesOn(plan);
    const id = await replacing(w, withFiles("two"), { before: () => editBody(w.other, plan, "mine") });
    expect(await stateOf(id)).toBe("done");
    expect(await textOf(plan)).toBe("mine");
    expect(await recorded(before)).toBe(2);
  });

  it("says a file is left out for want of room, and still updates the page", async () => {
    const w = await workspace();
    await imported(w.member, withFiles("one"));
    const { id } = await ready(w.member, withFiles("two", "%PDF-1.4 new and too big"));
    // Filled up between reading the export and starting it.
    await pool.query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) SELECT 'a_filler' || substr(md5($1), 1, 18), $1, id, repeat('f', 64), $2, 'application/octet-stream', 'f' FROM app.page WHERE workspace_id = $1 LIMIT 1", [w.id, QUOTA]);
    const view = await start(w.member, id);
    expect(whys(view)).toEqual(["Notes/data.pdf: the workspace's storage is full"]);
    expect(await textOf((await page(w.id, "Plan")).id)).toContain("two");
  });

  /** The pool, running `work` once just before the first statement holding `sql`. */
  function before(sql: string, work: () => Promise<void>): pg.Pool {
    let left = 1;
    const wrap = <T extends object>(on: T): T =>
      new Proxy(on, {
        get(t, k) {
          if (k === "connect") return async () => wrap(await (t as unknown as pg.Pool).connect());
          if (k === "query") {
            return async (...a: unknown[]) => {
              if (typeof a[0] === "string" && a[0].includes(sql) && left-- > 0) await work();
              return (t as unknown as { query: (...a: unknown[]) => unknown }).query(...a);
            };
          }
          const v = Reflect.get(t, k) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      });
    return wrap(pool);
  }
  /** Puts a page in the trash and deletes it for good, under one lock; answers what became of the deletion. */
  const remove = async (b: Browser, id: string): Promise<string> => {
    const op = (kind: "PATCH" | "DELETE", data: Op["data"] = {}): Op => {
      const said = { op: kind, table: "page" as const, id, data };
      return { ...said, opId: `${kind}.${id}`, createdAt: Date.now(), hash: hashOp(said) };
    };
    const { results } = await applyUpload(pool, b.userId, { installId: `gone.${id}`, ops: [op("PATCH", { trashed_at: new Date().toISOString() }), op("DELETE")] }, { forGood: true });
    return results.at(-1)!.status;
  };
  /** A page with an export in it, and the export changed and ready to go there again, started but not run. */
  /** Starts an import that nothing writes until the test does. */
  async function startOnly(b: Browser, id: string): Promise<void> {
    target = () => manual;
    try {
      expect((await b.call("POST", `/api/imports/${id}/start`, {})).statusCode).toBe(200);
    } finally {
      target = () => app;
    }
  }

  async function again(w: W): Promise<{ holder: string; id: string }> {
    const holder = `p_holder_${wsN}`;
    await pool.query("INSERT INTO app.page (id, workspace_id, title, sort_key, created_by) VALUES ($1, $2, 'Holder', 'a', $3)", [holder, w.id, w.member.userId]);
    await start(w.member, (await ready(w.member, withFiles("one"), "Export", { parentId: holder })).id);
    const { id } = await ready(w.member, withFiles("two"), "Export", { parentId: holder });
    await startOnly(w.member, id);
    return { holder, id };
  }

  /** Writes the import while an owner deletes the page it goes to, from just before `sql` runs; answers how each ended. */
  async function racing(w: W, sql: string, service: (removed: () => Promise<string>) => Bodies): Promise<{ wrote: string; removed: string; state: string }> {
    const owner = await signedIn("owner", w.id);
    const { holder, id } = await again(w);
    let removed: Promise<string> | undefined;
    const slow = before(sql, async () => {
      removed = remove(owner, holder);
      // Until it waits for the import.
      await expect.poll(async () => (await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rowCount, { timeout: 10_000 }).toBeGreaterThan(0);
    });
    const deps = { pool: slow, raw, files, quotaBytes: QUOTA, bodies: service(() => removed!) };
    const wrote = await writeJob(deps, (await loadJob(pool, id))!).then(() => "written", (e: Error) => e.message);
    return { wrote, removed: await removed!, state: await stateOf(id) };
  }

  it("records a page's files while the page it goes to is being deleted for good, and stops neither", async () => {
    const w = await workspace();
    // The page service is asked once the page is gone, and says so.
    const ended = await racing(w, "INSERT INTO app.attachment", (removed) => ({ ...bodies, replace: async (r) => (await removed(), bodies.replace(r)) }));
    expect(ended).toEqual({ wrote: "written", removed: "applied", state: "done" });
    const { rows } = await pool.query<{ left: { path: string; why: string }[] }>("SELECT result -> 'left' AS left FROM app.import_job WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 1", [w.id]);
    expect(rows[0]!.left).toEqual([expect.objectContaining({ path: "Notes/plan.md", why: expect.stringMatching(/^it couldn't be updated: /) })]);
    expect(await pagesOf(w.id)).toEqual([]);
  }, 20_000);

  it("finishes writing before the page it goes to is deleted for good", async () => {
    const w = await workspace();
    expect(await racing(w, "INSERT INTO app.import_item", () => bodies)).toEqual({ wrote: "written", removed: "applied", state: "done" });
    expect(await pagesOf(w.id)).toEqual([]);
  }, 20_000);

  it("doesn't name a page that is deleted for good just as it finishes", async () => {
    const w = await workspace();
    const me = { userId: (await signedIn("owner", w.id)).userId, workspaceId: w.id };
    const { id } = await ready(w.member, { "Plan.md": "# Plan", "Kept.md": "# Kept" });
    await startOnly(w.member, id);
    let removed: Promise<unknown> | undefined;
    let settled = false;
    // Between reading the names and saying what it made. The deletion waits for that, or it has nothing to take the name from.
    const slow = before("UPDATE app.import_job SET state = $3", async () => {
      const plan = (await page(w.id, "Plan")).id;
      await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = $1", [plan]);
      removed = lookAtPage(pool, me, plan).then(({ mark }) => deleteForGood(pool, me, plan, mark)).finally(() => (settled = true));
      await expect.poll(async () => settled || (await pool.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rowCount! > 0, { timeout: 10_000 }).toBe(true);
    });
    await writeJob({ pool: slow, raw, files, quotaBytes: QUOTA, bodies }, (await loadJob(pool, id))!);
    expect(await removed).toEqual({ deleted: 1 });
    const { state, top } = (await pool.query("SELECT state, result -> 'top' AS top FROM app.import_job WHERE id = $1", [id])).rows[0];
    expect([state, top.map((t: { title: string }) => t.title)]).toEqual(["done", ["Kept"]]);
  }, 20_000);

  it("ends when the page it goes to was deleted for good first", async () => {
    const w = await workspace();
    const owner = await signedIn("owner", w.id);
    const { holder, id } = await again(w);
    const files = () => pool.query("SELECT id, page_id FROM app.attachment WHERE workspace_id = $1 ORDER BY id", [w.id]);
    const before = (await files()).rows.map((r: { id: string }) => ({ id: r.id, page_id: null }));
    expect(await remove(owner, holder)).toBe("applied");
    await runner.kick();
    expect(await stateOf(id)).toBe("failed");
    // The files it had before are left without a page (decision 0159); the new ones were never recorded.
    expect((await files()).rows).toEqual(before);
    expect(await pagesOf(w.id)).toEqual([]);
  });
});

/** What to look at after a re-import (decision 0198). */
const looked = (view: Record<string, any>) => (view["result"]["look"] as { title: string }[]).map((w) => w.title);

describe("positive", () => {
  it("names what a re-import wrote, under the name a page was given here, and nothing it left as it was", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    await pool.query("UPDATE app.page SET title = 'Ours' WHERE id = $1", [plan.id]);
    const view = await imported(w.member, { ...V1, "Notes/plan.md": "# Roadmap\n\nShip it.\n\n![gone](lost.png)" });
    expect(view["result"]).toMatchObject({ updated: { pages: 1 } });
    // Its name was kept, and its text was written.
    expect(looked(view)).toEqual(["Ours"]);
    expect(view["result"]["fix"]).toMatchObject([{ pages: [{ id: plan.id, title: "Ours" }] }]);
  });
});

describe("negative", () => {
  it("names no page it left alone: unchanged, or changed here too", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const same = await imported(w.member, V1);
    expect(same["result"]).toMatchObject({ look: [], fix: [] });
    const v2 = { ...V1, "Notes/plan.md": "# Plan\n\nTheirs.\n\n![gone](lost.png)" };
    const { id } = await ready(w.member, v2);
    // Written in here after the preview, so it's found only as it is replaced.
    const plan = await page(w.id, "Plan");
    const edited = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Mine" }] }] };
    expect((await bodies.replace({ pageId: plan.id, userId: w.member.userId, expected: (await bodyHashNow(pool, plan.id))!, doc: edited, hash: bodyHashOf(edited) })).outcome).toBe("replaced");
    const view = await start(w.member, id);
    expect(whys(view)).toContain("Notes/plan.md: it was changed here and in the export; it's left as it is");
    expect(view["result"]).toMatchObject({ look: [], fix: [] });
  });
});

describe("edge cases", () => {
  it("names the copy imported beside a page changed here, not the page", async () => {
    const w = await workspace();
    await imported(w.member, V1);
    const plan = await page(w.id, "Plan");
    const edited = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Mine" }] }] };
    await bodies.replace({ pageId: plan.id, userId: w.member.userId, expected: (await bodyHashNow(pool, plan.id))!, doc: edited, hash: bodyHashOf(edited) });
    const { id } = await ready(w.member, { ...V1, "Notes/plan.md": "# Plan\n\nTheirs.\n\n![gone](lost.png)" });
    const view = await start(w.member, id, { beside: ["Notes/plan.md"] });
    expect(looked(view)).toEqual(["Plan (imported again)"]);
    expect(view["result"]["fix"][0]["pages"]).toEqual([{ id: (await page(w.id, "Plan (imported again)")).id, title: "Plan (imported again)", kind: "page" }]);
  });
});
