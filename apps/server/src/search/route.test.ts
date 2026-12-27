import { testDatabase } from "@workspace/db/testing";
import { TERMS_VERSION } from "@workspace/schema/terms";
import { encodeDoc, jsonToYDoc } from "@workspace/editor";
import { DEV_SECRET } from "@workspace/tokens";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../app.ts";
import { createInvite, ensureWorkspace } from "../invites.ts";
import { LinkLimiter } from "../links.ts";
import { memoryTransport } from "../mail.ts";
import { fold, indexDue } from "./indexer.ts";
import { MAX_RESULTS, search, type SearchAnswer } from "./route.ts";

/**
 * `POST /api/search` (M1b PR 2, decision 0073): who finds what, where a match is shown, and that nothing about a page
 * someone can't read gets out, through the API as the app calls it.
 */
const db = await testDatabase();
const pool = db.pool;
const ORIGIN = "http://localhost:5173";
const mail = memoryTransport();
let app: FastifyInstance;
let limited: FastifyInstance;
const WS = "w_search";

type Call = (query: unknown, opts?: { workspace?: string | null; at?: FastifyInstance }) => Promise<LightMyRequestResponse>;
type Person = { find: Call; id: string };
let count = 0;
async function signedIn(role: "owner" | "member" | "guest", workspace = WS): Promise<Person> {
  const n = ++count;
  const email = `search${n}@example.test`;
  const jar = new Map<string, string>();
  const raw = async (method: "POST", url: string, payload: unknown, headers: Record<string, string> = {}, at = app) => {
    const h: Record<string, string> = { "x-real-ip": `10.8.0.${n}`, origin: ORIGIN, ...headers };
    if (jar.size > 0) h["cookie"] = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await at.inject({ method, url, headers: h, payload: payload as object });
    for (const c of res.cookies as Array<{ name: string; value: string }>) jar.set(c.name, encodeURIComponent(c.value));
    return res;
  };
  const { secret } = await createInvite(pool, workspace, { role });
  await raw("POST", "/api/invites/start", { invite: secret });
  await raw("POST", "/api/auth/email-otp/send-verification-otp", { email, type: "sign-in" });
  const code = /is (\d{8})/.exec(mail.sent.filter((m) => m.to === email).at(-1)!.text)![1]!;
  await raw("POST", "/api/auth/sign-in/email-otp", { email, otp: code });
  expect((await raw("POST", "/api/invites/redeem", { terms: TERMS_VERSION, name: `Searcher ${n}` })).statusCode).toBe(200);
  const id = (await pool.query<{ id: string }>(`SELECT id FROM auth."user" WHERE email = $1`, [email])).rows[0]!.id;
  const find: Call = (query, { workspace: w = workspace, at = app } = {}) => raw("POST", "/api/search", query === undefined ? {} : typeof query === "string" ? { query } : query, w === null ? {} : { "x-workspace-id": w }, at);
  return { find, id };
}

const doc = (blocks: Array<[string, string]>) => Buffer.from(encodeDoc(jsonToYDoc({ type: "doc", content: blocks.map(([id, text]) => ({ type: "paragraph", attrs: { id }, content: [{ type: "text", text }] })) })));
async function page(id: string, title: string, blocks: Array<[string, string]> = [], extra: { scope?: "private"; owner?: string; workspace?: string; kind?: string; parent?: string } = {}) {
  await pool.query("INSERT INTO app.page (id, workspace_id, sort_key, title, scope, owner_id, kind, parent_id) VALUES ($1, $2, 'a', $3, $4, $5, $6, $7)", [
    id,
    extra.workspace ?? WS,
    title,
    extra.scope ?? "workspace",
    extra.owner ?? null,
    extra.kind ?? "page",
    extra.parent ?? null,
  ]);
  if (blocks.length > 0) await pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2)", [id, doc(blocks)]);
}
const reindex = async () => {
  await fold(pool);
  await pool.query("UPDATE app.page_text_due SET due_at = now() - interval '1 second'");
  await indexDue({ pool, pauseMs: 0 });
};
const answer = (res: LightMyRequestResponse): SearchAnswer => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as SearchAnswer;
};
const ids = async (who: Person, query: string) => answer(await who.find(query)).results.map((r) => r.pageId);

let owner: Person;
let member: Person;
let guest: Person;
let outsider: Person;

beforeAll(async () => {
  app = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail });
  limited = buildApp({ pool, tokenSecret: DEV_SECRET, production: false, publicUrl: ORIGIN, mail, searchLimiter: new LinkLimiter({ max: 2 }) });
  await ensureWorkspace(pool, WS, "Search");
  await ensureWorkspace(pool, "w_elsewhere", "Elsewhere");
  owner = await signedIn("owner");
  member = await signedIn("member");
  guest = await signedIn("guest");
  outsider = await signedIn("owner", "w_elsewhere");
  await page("plan", "Quarterly plan", [
    ["b-intro", "An introduction"],
    ["b-budget", "Budget review with legal, and the plan for hiring"],
  ]);
  await page("notes", "Meeting notes");
  // A real mention, as the editor writes it: a node, not text.
  const withMention = { type: "doc", content: [{ type: "paragraph", attrs: { id: "b-n" }, content: [{ type: "text", text: "Planning with " }, { type: "mention", attrs: { kind: "user", targetId: member.id } }, { type: "text", text: " on 東京都の会議" }] }] };
  await pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ('notes', $1)", [Buffer.from(encodeDoc(jsonToYDoc(withMention)))]);
  await page("mine", "My secret plan", [["b-s", "private planning"]], { scope: "private", owner: member.id });
  await page("trashed", "Trashed plan", [["b-t", "gone planning"]]);
  await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = 'trashed'");
  await page("shared", "Shared plan for guests", [["b-g", "guest planning"]]);
  await page("vendors", "Vendors", [], { kind: "database" });
  await page("row1", "Acme", [], { kind: "row", parent: "vendors" });
  await pool.query(`INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ('notes', 'vendors', $1, 'workspace', 'a', '{"id":"notes","name":"Notes","type":"text","deletedAt":null}')`, [WS]);
  await pool.query(`INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) VALUES ('row1', 'vendors', $1, 'workspace', '{"notes":"Renewal plan due in March"}')`, [WS]);
  for (const p of ["shared", "vendors"]) {
    await pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ($1, $2, 'view') ON CONFLICT DO NOTHING", [p, guest.id]);
    await pool.query("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key, kind) VALUES ($2 || ':' || $1, $2, $1, $3, 'view', $1, 'a', 'page')", [p, guest.id, WS]);
  }
  // A page link before the block that matches: its marker is no word, so "pages" opens the second block.
  const linked = { type: "doc", content: [{ type: "pageLink", attrs: { id: "b-link", pageId: "plan" } }, { type: "paragraph", attrs: { id: "b-pages" }, content: [{ type: "text", text: "Numbered pages" }] }] };
  await page("linked", "Linked");
  await pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ('linked', $1)", [Buffer.from(encodeDoc(jsonToYDoc(linked)))]);
  await page("far", "Elsewhere plan", [["b-f", "planning far away"]], { workspace: "w_elsewhere" });
  await reindex();
}, 120_000);
afterAll(async () => {
  await app.close();
  await limited.close();
  await db.drop();
});

describe("positive", () => {
  it("finds a member the workspace's pages and rows and their own Private ones, by any word's beginning", async () => {
    expect((await ids(member, "plan")).sort()).toEqual(["mine", "notes", "plan", "row1", "shared"]);
    expect((await ids(owner, "plan")).sort()).toEqual(["notes", "plan", "row1", "shared"]);
  });

  it("finds a guest the pages shared with them and a shared database's rows, and nothing else", async () => {
    expect((await ids(guest, "plan")).sort()).toEqual(["row1", "shared"]);
  });

  it("needs every word, wherever each is: one in the title, another in the body or a cell", async () => {
    expect(await ids(member, "quarterly legal")).toEqual(["plan"]);
    expect(await ids(member, "acme renewal")).toEqual(["row1"]);
    expect(await ids(member, "quarterly renewal")).toEqual([]);
  });

  it("shows the block where the most words match, with the matches marked, and opens there", async () => {
    const [found] = answer(await member.find("budget hiring")).results;
    expect(found).toMatchObject({ pageId: "plan", title: "Quarterly plan", kind: "page", blockId: "b-budget" });
    expect(found!.snippet.filter((s) => "text" in s && s.mark).map((s) => ("text" in s ? s.text : ""))).toEqual(["Budget", "hiring"]);
  });

  it("shows a cell for a match in a row's cell, and nothing more for one in a title alone", async () => {
    const [row] = answer(await member.find("renewal")).results;
    expect(row).toMatchObject({ pageId: "row1", kind: "row", blockId: null });
    expect(row!.snippet.some((s) => "text" in s && s.mark && s.text === "Renewal")).toBe(true);
    const [titled] = answer(await member.find("quarterly")).results;
    expect(titled).toMatchObject({ pageId: "plan", blockId: null, snippet: [] });
  });

  it("ranks a match in the title above one in the body", async () => {
    const found = await ids(member, "meeting");
    expect(found[0]).toBe("notes");
    await page("body-only", "Unrelated", [["x", "meeting minutes"]]);
    await reindex();
    expect(await ids(member, "meeting")).toEqual(["notes", "body-only"]);
  });

  it("finds Japanese by a phrase that stands together, and gives mentions by id", async () => {
    const [found] = answer(await member.find("会議")).results;
    expect(found!.pageId).toBe("notes");
    expect(found!.snippet).toContainEqual({ mention: { kind: "user", id: member.id } });
    expect(await ids(member, "京都の")).toEqual(["notes"]);
    expect(await ids(member, "都会")).toEqual([]);
  });
});

describe("negative", () => {
  it("asks who you are, and which workspace, before anything", async () => {
    const res = await app.inject({ method: "POST", url: "/api/search", headers: { origin: ORIGIN, "x-workspace-id": WS }, payload: { query: "plan" } });
    expect(res.statusCode).toBe(401);
    expect((await member.find("plan", { workspace: null })).statusCode).toBe(400);
    expect((await outsider.find("plan", { workspace: WS })).statusCode).toBe(404);
  });

  it("refuses a query over 200 characters, one that isn't text, and extra fields", async () => {
    expect((await member.find("x".repeat(201))).statusCode).toBe(400);
    expect((await member.find({ query: 5 })).statusCode).toBe(400);
    expect((await member.find({ query: "plan", workspace: WS })).statusCode).toBe(400);
    expect((await member.find(undefined)).statusCode).toBe(400);
  });

  it("finds nothing in the trash, in someone else's Private section, or in another workspace", async () => {
    expect(await ids(owner, "secret")).toEqual([]);
    expect(await ids(member, "trashed")).toEqual([]);
    expect(await ids(member, "elsewhere far")).toEqual([]);
    expect(await ids(outsider, "plan")).toEqual(["far"]);
  });

  it("gives a person at most 60 searches a minute", async () => {
    expect((await member.find("plan", { at: limited })).statusCode).toBe(200);
    expect((await member.find("plan", { at: limited })).statusCode).toBe(200);
    const third = await member.find("plan", { at: limited });
    expect(third.statusCode).toBe(429);
    expect((await owner.find("plan", { at: limited })).statusCode).toBe(200);
  });

  it("stops a search that takes too long, and says so", async () => {
    const slow = {
      connect: async () => ({
        query: async (sql: string) => {
          if (sql.startsWith("WITH")) throw Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
          return { rows: [] };
        },
        release: () => {},
      }),
    } as unknown as pg.Pool;
    await expect(search(slow, WS, member.id, "plan")).rejects.toMatchObject({ status: 503 });
    // The limit is Postgres's to keep: the search sets it for its own transaction.
    const said: string[] = [];
    const recording = { connect: async () => ({ query: async (sql: string) => (said.push(sql), { rows: sql.includes("found AS") ? [{ ids: [], preparing: false }] : [] }), release: () => {} }) } as unknown as pg.Pool;
    await search(recording, WS, member.id, "plan");
    expect(said.slice(0, 2)).toEqual(["BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY", expect.stringMatching(/^SET LOCAL statement_timeout = 2000;/)]);
    const broken = { connect: async () => ({ query: async (sql: string) => (sql.startsWith("WITH") ? Promise.reject(new Error("boom")) : { rows: [] }), release: () => {} }) } as unknown as pg.Pool;
    await expect(search(broken, WS, member.id, "plan")).rejects.toThrow("boom");
  });
});

describe("edge cases", () => {
  it("opens at the block that matched, not one whose page link's marker holds the word", async () => {
    const [found] = answer(await member.find("page")).results;
    expect(found).toMatchObject({ pageId: "linked", blockId: "b-pages" });
    expect(found!.snippet.some((s) => "mark" in s && s.mark === true)).toBe(true);
    expect(await ids(member, "user")).toEqual([]);
  });

  it("counts a query's 200 characters as the field does, in UTF-16 units", async () => {
    expect((await member.find("🙂".repeat(100))).statusCode).toBe(200);
    expect((await member.find("🙂".repeat(101))).statusCode).toBe(400);
  });

  it("answers nothing for a query without letters or digits, without asking the database", async () => {
    expect(answer(await member.find("  !!! 🙂 "))).toEqual({ results: [], preparing: false });
    expect(answer(await member.find(""))).toEqual({ results: [], preparing: false });
  });

  it("is never kept by a browser or a proxy", async () => {
    expect((await member.find("plan")).headers["cache-control"]).toBe("no-store");
  });

  it("follows the trash, a restore and a move to Private as they happen, without reading the page again", async () => {
    await pool.query("UPDATE app.page SET trashed_at = now() WHERE id = 'plan'");
    expect(await ids(owner, "quarterly")).toEqual([]);
    await pool.query("UPDATE app.page SET trashed_at = NULL WHERE id = 'plan'");
    expect(await ids(owner, "quarterly")).toEqual(["plan"]);
    await pool.query("UPDATE app.page SET scope = 'private', owner_id = $1 WHERE id = 'plan'", [member.id]);
    expect(await ids(owner, "quarterly")).toEqual([]);
    expect(await ids(member, "quarterly")).toEqual(["plan"]);
    await pool.query("UPDATE app.page SET scope = 'workspace', owner_id = NULL WHERE id = 'plan'");
  });

  it("finds an edit once the page is read again, and no longer what was taken out", async () => {
    await pool.query("UPDATE page_bodies.page_body SET snapshot = $1 WHERE page_id = 'notes'", [doc([["b-n", "Retrospective agenda"]])]);
    expect(await ids(member, "retrospective")).toEqual([]);
    await reindex();
    expect(await ids(member, "retrospective")).toEqual(["notes"]);
    expect(await ids(member, "会議")).toEqual([]);
  });

  it("says pages are being prepared while ones the person can read wait for a catch-up, and only those", async () => {
    expect(answer(await member.find("plan")).preparing).toBe(false);
    // A page someone has just typed in is no news.
    await pool.query("INSERT INTO app.page_text_due (page_id, stamp, due_at, first_at, fresh) VALUES ('mine', 1, now() + interval '1 hour', now(), true)");
    expect(answer(await member.find("plan")).preparing).toBe(false);
    expect(answer(await member.find("zzzz")).preparing).toBe(false);
    await pool.query("DELETE FROM app.page_text_due WHERE page_id = 'mine'");
    await pool.query("INSERT INTO app.page_text_due (page_id, stamp, due_at, first_at, fresh) VALUES ('mine', 1, now() + interval '1 hour', now(), false)");
    expect(answer(await member.find("plan")).preparing).toBe(true);
    expect(answer(await member.find("zzzz")).preparing).toBe(true);
    expect(answer(await owner.find("plan")).preparing).toBe(false);
    await pool.query("DELETE FROM app.page_text_due WHERE page_id = 'mine'");
  });

  it("answers at most 30 results", async () => {
    for (let i = 0; i < 35; i++) await page(`many${i}`, `Manyfold ${i}`);
    await reindex();
    expect(answer(await member.find("manyfold")).results).toHaveLength(MAX_RESULTS);
  });

  it("answers in time for a workspace of 2,000 pages", async () => {
    await pool.query(
      `INSERT INTO app.page (id, workspace_id, sort_key, title) SELECT 'bulk' || g, $1, 'a', 'Bulk page ' || g || ' about budgets' FROM generate_series(1, 2000) g`,
      [WS],
    );
    await reindex();
    const started = performance.now();
    expect(answer(await member.find("budgets")).results).toHaveLength(MAX_RESULTS);
    expect(performance.now() - started).toBeLessThan(2_000);
  }, 120_000);
});
