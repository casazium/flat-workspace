import { testDatabase } from "@workspace/db/testing";
import { memberAccess } from "@workspace/sync/access";
import { startPageServer, type PageServer } from "@workspace/sync/server";
import { DEV_SECRET, type AgentNote } from "@workspace/tokens";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { syncBodies, type Bodies } from "../imports/bodies.ts";
import { applyUpload } from "../upload/apply.ts";
import { hashOp, type Op } from "../upload/parse.ts";
import {
  callerOf,
  createPage,
  createRow,
  editPage,
  getDatabase,
  getPage,
  getRows,
  listPages,
  MAX_LIST,
  MAX_NAMED, movePage, pagesNamed,
  placeOf,
  previewEdit, previewRename,
  renamePage,
  search,
  ToolError,
  trashPage,
  trashRow,
  updateRow,
  whoami,
  type Caller,
  type ToolDeps,
} from "./tools.ts";
import { readPage, storeText } from "../search/indexer.ts";

/**
 * The tools chat and the MCP server share (M6 PR 2b; decision 0081), against Postgres and a real page service: what
 * each person reaches through them is what they reach on their own screens, never more, checked again on every call.
 */
const db = await testDatabase();
const pool = db.pool;
let sync: PageServer;
let deps: ToolDeps;
let away: ToolDeps;

beforeAll(async () => {
  sync = await startPageServer({ pool, tokenSecret: DEV_SECRET, access: memberAccess(pool), retryBaseMs: 5 });
  deps = { pool, bodies: syncBodies({ url: sync.url, secret: DEV_SECRET, timeoutMs: 10_000 }) };
  away = { pool, bodies: syncBodies({ url: "ws://127.0.0.1:9", secret: DEV_SECRET, timeoutMs: 200 }) };
});
afterAll(async () => {
  await sync.stop();
  await db.drop();
});

const CHAT: AgentNote = { via: "chat", key: "c_tools" };
let n = 0;
let keys = 0;
const key = () => `key_${++keys}_${"k".repeat(8)}`;

/** A workspace with an owner, a member, a guest and a removed member, plus someone in another workspace. */
async function world() {
  const ws = `w_tools_${++n}`;
  const other = `w_tools_other_${n}`;
  const people = { ann: `ann_t${n}`, ben: `ben_t${n}`, gus: `gus_t${n}`, rex: `rex_t${n}`, out: `out_t${n}` };
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Tools'), ($2, 'Other')", [ws, other]);
  for (const [who, id] of Object.entries(people)) {
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $2, $1 || '@example.test', true)`, [id, who]);
    await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2)", [id, who]);
  }
  const member = (id: string, role: string, workspace = ws, removed = false) =>
    pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END)", [workspace, id, role, removed]);
  await member(people.ann, "owner");
  await member(people.ben, "member");
  await member(people.gus, "guest");
  await member(people.rex, "member", ws, true);
  await member(people.out, "owner", other);
  const caller = (userId: string, over: Partial<Omit<Caller, "role">> = {}) => callerOf(pool, { userId, workspaceId: ws, level: "trash", agent: CHAT, privateAllowed: true, ...over });
  /** Writes as someone through the upload path, as their device would. */
  const upload = async (actor: string, ops: Array<Omit<Op, "opId" | "createdAt" | "hash">>) => {
    const full = ops.map((o, i) => ({ ...o, opId: `seed.${++keys}.${i}`, createdAt: Date.now(), hash: hashOp(o) }) as Op);
    const { results } = await applyUpload(pool, actor, { installId: "seed", ops: full });
    expect(results.map((r) => r.status)).toEqual(full.map(() => "applied"));
  };
  return { ws, other, ...people, caller, upload };
}
type World = Awaited<ReturnType<typeof world>>;

/** A page made by the owner with some text, through the tools. */
async function made(w: World, markdown = "One\n\nTwo", over: { parentId?: string; private?: boolean; by?: string; title?: string } = {}) {
  const { pageId } = await createPage(deps, await w.caller(over.by ?? w.ann), { title: over.title ?? "Plan", markdown, idempotencyKey: key(), ...over });
  return pageId;
}
const share = (w: World, pageId: string, userId: string, level: "view" | "edit") => w.upload(w.ann, [{ op: "PUT", table: "page_share", id: `${userId}:${pageId}`, data: { level } }]);

async function refused(promise: Promise<unknown>, code: ToolError["code"], message?: RegExp) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ToolError);
  expect((error as ToolError).code).toBe(code);
  if (message !== undefined) expect((error as ToolError).message).toMatch(message);
}
/** Puts the page in the search index, as the indexer would. */
const indexed = async (pageId: string) => expect(await storeText(pool, pageId, "9000000000000000000", (await readPage(pool, pageId))!)).toBe(true);
const actions = async (ws: string) => (await pool.query("SELECT user_id, via, key, action, page_id FROM app.agent_action WHERE workspace_id = $1 ORDER BY at, id", [ws])).rows;
const versions = async (pageId: string) => (await pool.query("SELECT kind, note FROM page_bodies.page_history WHERE page_id = $1 ORDER BY taken_at", [pageId])).rows;

/** A database with a text and a select property, made by the owner. */
async function database(w: World) {
  const dbId = `p_db_${++n}`;
  const [text, select] = [`p_text${"t".repeat(20)}${n}`, `p_select${"s".repeat(20)}${n}`];
  await w.upload(w.ann, [
    { op: "PUT", table: "page", id: dbId, data: { workspace_id: w.ws, parent_id: null, scope: "workspace", title: "Tasks", sort_key: "m", kind: "database" } },
    { op: "PUT", table: "database_property", id: text, data: { database_id: dbId, position: "a", property: { id: text, name: "Notes", version: 0, type: "text", deletedAt: null } } },
    {
      op: "PUT",
      table: "database_property",
      id: select,
      data: { database_id: dbId, position: "b", property: { id: select, name: "Status", version: 0, type: "select", options: [{ id: "o_done", name: "Done", color: "green" }], deletedAt: null } },
    },
  ]);
  return { dbId, text, select };
}

describe("positive", () => {
  it("says who's asking, in which workspace, with what role and level", async () => {
    const w = await world();
    expect(await whoami(deps, await w.caller(w.ben, { level: "read" }))).toEqual({ user: { id: w.ben, name: "ben" }, workspace: { id: w.ws, name: "Tools" }, role: "member", level: "read" });
  });

  it("makes a page from Markdown, reads it back with its blocks' ids and hashes, and records the action", async () => {
    const w = await world();
    const pageId = await made(w, "# Heading\n\nSome *text*");
    const read = await getPage(deps, await w.caller(w.ben), { pageId });
    expect(read.page).toEqual({ id: pageId, title: "Plan", kind: "page", parentId: null });
    expect(read.markdown).toBe("# Heading\n\nSome *text*");
    expect(read.blocks.map((b) => b.type)).toEqual(["heading", "paragraph"]);
    expect(read.blocks.every((b) => /^b_/.test(b.id ?? "") && /^[0-9a-f]{16}$/.test(b.hash))).toBe(true);
    expect(await actions(w.ws)).toEqual([{ user_id: w.ann, via: "chat", key: "c_tools", action: "create_page", page_id: pageId }]);
  });

  it("adds at the end, after a block, and in place of blocks, each kept in history as the agent's", async () => {
    const w = await world();
    const pageId = await made(w, "One\n\nTwo");
    const ben = await w.caller(w.ben, { agent: { via: "mcp", key: "t_ben", name: "Laptop" } });
    await editPage(deps, ben, { pageId, place: "end", markdown: "Three" });
    let read = await getPage(deps, ben, { pageId });
    await editPage(deps, ben, { pageId, place: { after: read.blocks[0]!.id, hashes: [read.blocks[0]!.hash] }, markdown: "One and a half" });
    read = await getPage(deps, ben, { pageId });
    expect(read.markdown).toBe("One\n\nOne and a half\n\nTwo\n\nThree");
    const [, second, third] = read.blocks;
    await editPage(deps, ben, { pageId, place: { from: second!.id, to: third!.id, hashes: [second!.hash, third!.hash] }, markdown: "Middle" });
    expect((await getPage(deps, ben, { pageId })).markdown).toBe("One\n\nMiddle\n\nThree");
    // The page as it was made is kept first; then three changes through one token within the interval are one version.
    expect(await versions(pageId)).toEqual([
      { kind: "edits", note: null },
      { kind: "agent", note: { via: "mcp", key: "t_ben", name: "Laptop" } },
    ]);
  });

  it("lists pages a page at a time, top level and under a page, and searches what the person may read", async () => {
    const w = await world();
    const top = await made(w, "alpha", { title: "Top" });
    const kids: string[] = [];
    for (let i = 0; i < 3; i++) kids.push(await made(w, `child ${i}`, { parentId: top, title: `Kid ${i}` }));
    const ben = await w.caller(w.ben);
    const first = await listPages(deps, ben, { parentId: top, limit: 2 });
    expect(first.pages.map((p) => p.id)).toEqual(kids.slice(0, 2));
    const second = await listPages(deps, ben, { parentId: top, limit: 2, cursor: first.next });
    expect(second).toEqual({ pages: [expect.objectContaining({ id: kids[2], title: "Kid 2", parentId: top, children: false })], next: null });
    expect((await listPages(deps, ben, {})).pages).toEqual([expect.objectContaining({ id: top, children: true, private: false })]);
    await indexed(top);
    expect(await search(deps, ben, { query: "alpha" })).toEqual({ results: [{ pageId: top, title: "Top", kind: "page", blockId: expect.any(String), snippet: "alpha" }], preparing: expect.any(Boolean) });
  });

  it("reads a database's properties and rows, and adds, changes and trashes a row", async () => {
    const w = await world();
    const { dbId, text, select } = await database(w);
    const ben = await w.caller(w.ben);
    expect(await getDatabase(deps, ben, { databaseId: dbId })).toEqual({
      database: { id: dbId, title: "Tasks" },
      properties: [
        { id: text, name: "Notes", type: "text" },
        { id: select, name: "Status", type: "select", options: [{ id: "o_done", name: "Done" }] },
      ],
    });
    const { rowId } = await createRow(deps, ben, { databaseId: dbId, title: "Write tests", cells: { [text]: "soon" }, idempotencyKey: key() });
    await updateRow(deps, ben, { rowId, cells: { [select]: "o_done" }, idempotencyKey: key() });
    expect((await getRows(deps, ben, { databaseId: dbId })).rows).toEqual([{ id: rowId, title: "Write tests", cells: { [text]: "soon", [select]: "o_done" } }]);
    await trashRow(deps, ben, { rowId, idempotencyKey: key() });
    expect((await getRows(deps, ben, { databaseId: dbId })).rows).toEqual([]);
    expect((await actions(w.ws)).map((a) => a.action)).toEqual(["create_row", "update_row", "trash_row"]);
  });

  it("renames a page and a database, as the person, leaving the text alone, and records it", async () => {
    const w = await world();
    const pageId = await made(w, "# Title One", { title: "" });
    const { dbId } = await database(w);
    const ben = await w.caller(w.ben);
    expect(await previewRename(deps, ben, { pageId, title: " Bob's Page " })).toEqual({ page: { id: pageId, title: "" }, title: "Bob's Page" });
    expect((await getPage(deps, ben, { pageId })).page.title).toBe("");
    expect(await renamePage(deps, ben, { pageId, title: " Bob's Page ", was: "", idempotencyKey: key() })).toEqual({ pageId });
    await renamePage(deps, ben, { pageId: dbId, title: "Jobs", idempotencyKey: key() });
    expect(await getPage(deps, ben, { pageId })).toMatchObject({ page: { title: "Bob's Page" }, markdown: "# Title One" });
    expect((await getDatabase(deps, ben, { databaseId: dbId })).database.title).toBe("Jobs");
    expect((await actions(w.ws)).filter((a) => a.action === "rename_page").map((a) => [a.user_id, a.page_id])).toEqual([
      [w.ben, pageId],
      [w.ben, dbId],
    ]);
  });

  it("moves a page under another and trashes one, as the person", async () => {
    const w = await world();
    const [a, b] = [await made(w, "a", { title: "A" }), await made(w, "b", { title: "B" })];
    const ben = await w.caller(w.ben);
    await movePage(deps, ben, { pageId: b, parentId: a, idempotencyKey: key() });
    expect((await listPages(deps, ben, { parentId: a })).pages.map((p) => p.id)).toEqual([b]);
    await trashPage(deps, ben, { pageId: a, idempotencyKey: key() });
    await refused(getPage(deps, ben, { pageId: b }), "not_found");
    expect((await actions(w.ws)).map((a) => [a.user_id, a.action])).toEqual([
      [w.ann, "create_page"],
      [w.ann, "create_page"],
      [w.ben, "move_page"],
      [w.ben, "trash_page"],
    ]);
  });

  it("a guest reads and changes only what is shared with them, at its level", async () => {
    const w = await world();
    const [viewed, edited, hidden] = [await made(w, "viewed"), await made(w, "edited"), await made(w, "hidden")];
    await share(w, viewed, w.gus, "view");
    await share(w, edited, w.gus, "edit");
    const gus = await w.caller(w.gus);
    expect((await getPage(deps, gus, { pageId: viewed })).markdown).toBe("viewed");
    await refused(getPage(deps, gus, { pageId: hidden }), "not_found");
    await refused(editPage(deps, gus, { pageId: viewed, place: "end", markdown: "mine" }), "not_found", /doesn't exist or can't be changed/);
    await editPage(deps, gus, { pageId: edited, place: "end", markdown: "mine" });
    expect((await getPage(deps, gus, { pageId: edited })).markdown).toBe("edited\n\nmine");
    expect((await listPages(deps, gus, {})).pages.map((p) => p.id).sort()).toEqual([viewed, edited].sort());
  });
});

describe("negative", () => {
  it("someone removed, or never a member, can do nothing, and a removal stops the next call", async () => {
    const w = await world();
    await refused(w.caller(w.rex), "not_found");
    await refused(w.caller(w.out), "not_found");
    const ben = await w.caller(w.ben);
    const pageId = await made(w);
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [w.ws, w.ben]);
    await refused(w.caller(w.ben), "not_found");
    // A caller looked up before the removal still meets the page's own check.
    await refused(getPage(deps, ben, { pageId }), "not_found");
  });

  it("a page in another workspace, in the trash, or that doesn't exist reads as missing, in the same words", async () => {
    const w = await world();
    const theirs = (await createPage(deps, await callerOf(pool, { userId: w.out, workspaceId: w.other, level: "trash", agent: CHAT, privateAllowed: true }), { title: "X", markdown: "x", idempotencyKey: key() })).pageId;
    const trashed = await made(w);
    await trashPage(deps, await w.caller(w.ann), { pageId: trashed, idempotencyKey: key() });
    // Ann is in the other workspace too: a call made in this one still doesn't reach its pages.
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [w.other, w.ann]);
    const ann = await w.caller(w.ann);
    const answers = new Set<string>();
    for (const pageId of [theirs, trashed, "p_nothing", "", "two words", 7]) {
      for (const call of [() => getPage(deps, ann, { pageId }), () => listPages(deps, ann, { parentId: pageId })]) {
        const error = await call().catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ToolError);
        answers.add((error as ToolError).message);
      }
    }
    expect([...answers]).toEqual(["that page doesn't exist or can't be reached"]);
    await refused(movePage(deps, ann, { pageId: trashed, idempotencyKey: key() }), "not_found", /can't be changed/);
    await refused(movePage(deps, ann, { pageId: theirs, idempotencyKey: key() }), "not_found", /can't be changed/);
  });

  it("someone else's Private page is missing to everyone else, owners included", async () => {
    const w = await world();
    const mine = await made(w, "secret", { by: w.ben, private: true });
    expect((await getPage(deps, await w.caller(w.ben), { pageId: mine })).markdown).toBe("secret");
    await refused(getPage(deps, await w.caller(w.ann), { pageId: mine }), "not_found");
    expect((await listPages(deps, await w.caller(w.ann), {})).pages.map((p) => p.id)).not.toContain(mine);
  });

  it("Private pages stay out where an admin could read what is sent, unless the person allowed it", async () => {
    const w = await world();
    const mine = await made(w, "secret", { by: w.ben, private: true });
    const closed = await w.caller(w.ben, { privateAllowed: false });
    await refused(getPage(deps, closed, { pageId: mine }), "not_found");
    await refused(editPage(deps, closed, { pageId: mine, place: "end", markdown: "x" }), "not_found");
    expect((await listPages(deps, closed, {})).pages.map((p) => p.id)).not.toContain(mine);
    await refused(createPage(deps, closed, { title: "P", markdown: "", private: true, idempotencyKey: key() }), "invalid", /Private/);
    // A child of a Private page isn't reachable either.
    const child = await made(w, "child", { by: w.ben, parentId: mine });
    await refused(getPage(deps, closed, { pageId: child }), "not_found");
  });

  it("a read-only connection can't write, and a writing one can't trash", async () => {
    const w = await world();
    const pageId = await made(w);
    const { dbId } = await database(w);
    const reader = await w.caller(w.ben, { level: "read" });
    const writer = await w.caller(w.ben, { level: "write" });
    for (const call of [
      createPage(deps, reader, { title: "x", idempotencyKey: key() }),
      editPage(deps, reader, { pageId, place: "end", markdown: "x" }),
      movePage(deps, reader, { pageId, idempotencyKey: key() }),
      createRow(deps, reader, { databaseId: dbId, idempotencyKey: key() }),
      updateRow(deps, reader, { rowId: pageId, title: "x", idempotencyKey: key() }),
    ]) {
      await refused(call, "level", /only read/);
    }
    await refused(trashPage(deps, writer, { pageId, idempotencyKey: key() }), "level", /trash/);
    await refused(trashRow(deps, writer, { rowId: pageId, idempotencyKey: key() }), "level", /trash/);
    expect((await getPage(deps, reader, { pageId })).markdown).toBe("One\n\nTwo");
  });

  it("refuses a change to blocks that changed since they were read, writing nothing", async () => {
    const w = await world();
    const pageId = await made(w, "One\n\nTwo");
    const ben = await w.caller(w.ben);
    const read = await getPage(deps, ben, { pageId });
    await editPage(deps, await w.caller(w.ann), { pageId, place: { from: read.blocks[0]!.id, hashes: [read.blocks[0]!.hash] }, markdown: "Uno" });
    await refused(editPage(deps, ben, { pageId, place: { from: read.blocks[0]!.id, hashes: [read.blocks[0]!.hash] }, markdown: "Eins" }), "changed", /read it again/);
    await refused(editPage(deps, ben, { pageId, place: { after: read.blocks[0]!.id, hashes: [read.blocks[0]!.hash] }, markdown: "x" }), "changed");
    await refused(editPage(deps, ben, { pageId, place: { after: "b_gone", hashes: [read.blocks[1]!.hash] }, markdown: "x" }), "changed", /isn't on the page/);
    expect((await getPage(deps, ben, { pageId })).markdown).toBe("Uno\n\nTwo");
  });

  it("refuses malformed input: places, keys, titles, text, cells, cursors and limits", async () => {
    const w = await world();
    const pageId = await made(w);
    const ann = await w.caller(w.ann);
    for (const place of [undefined, null, "start", {}, { after: "b" }, { after: "b", hashes: ["xyz"] }, { from: "a", hashes: [] }, { from: "a", to: 3, hashes: ["0".repeat(16)] }]) {
      expect(() => placeOf(place), JSON.stringify(place)).toThrow(ToolError);
    }
    await refused(createPage(deps, ann, { title: "x" }), "invalid", /idempotency key/);
    await refused(createPage(deps, ann, { title: "x", idempotencyKey: "short" }), "invalid");
    await refused(createPage(deps, ann, { title: "line\nbreak", idempotencyKey: key() }), "invalid", /title/);
    await refused(createPage(deps, ann, { title: 5, idempotencyKey: key() }), "invalid");
    await refused(createPage(deps, ann, { title: "x", markdown: 5, idempotencyKey: key() }), "invalid", /Markdown/);
    await refused(createPage(deps, ann, { title: "x", parentId: pageId, idempotencyKey: key(), markdown: "", private: "yes" }), "invalid", /private with true or false/);
    await refused(editPage(deps, ann, { pageId, place: "end", markdown: "x".repeat(200_001) }), "invalid", /at most/);
    await refused(listPages(deps, ann, { cursor: "not-a-cursor" }), "invalid", /cursor/);
    await refused(listPages(deps, ann, { limit: 0 }), "invalid");
    await refused(listPages(deps, ann, { limit: MAX_LIST + 1 }), "invalid");
    await refused(search(deps, ann, { query: "  " }), "invalid");
    const { dbId } = await database(w);
    await refused(createRow(deps, ann, { databaseId: dbId, cells: [1], idempotencyKey: key() }), "invalid", /cells/);
    await refused(createRow(deps, ann, { databaseId: dbId, cells: { p_nope: "x" }, idempotencyKey: key() }), "invalid", /no such property/);
    await refused(updateRow(deps, ann, { rowId: pageId, idempotencyKey: key() }), "invalid", /say what changes/);
    await refused(updateRow(deps, ann, { rowId: pageId, title: "x", idempotencyKey: key() }), "not_found", /row/);
    await refused(createRow(deps, ann, { databaseId: pageId, idempotencyKey: key() }), "not_found", /database/);
    await refused(getRows(deps, ann, { databaseId: pageId }), "not_found");
  });

  it("refuses pages under a database, rows moved or trashed as pages, and pages under rows", async () => {
    const w = await world();
    const { dbId } = await database(w);
    const ann = await w.caller(w.ann);
    const { rowId } = await createRow(deps, ann, { databaseId: dbId, title: "r", idempotencyKey: key() });
    await refused(createPage(deps, ann, { parentId: dbId, title: "x", idempotencyKey: key() }), "invalid", /rows go in a database/);
    await refused(movePage(deps, ann, { pageId: rowId, idempotencyKey: key() }), "invalid", /stays in its database/);
    await refused(trashPage(deps, ann, { pageId: rowId, idempotencyKey: key() }), "invalid", /trash_row/);
    const pageId = await made(w);
    await refused(movePage(deps, ann, { pageId, parentId: rowId, idempotencyKey: key() }), "invalid", /under pages/);
    await refused(trashRow(deps, ann, { rowId: pageId, idempotencyKey: key() }), "not_found", /row/);
  });

  it("refuses a rename without access or level, of a row, to nothing or the same title, and from a title it no longer has", async () => {
    const w = await world();
    const [pageId, theirs] = [await made(w), await made(w, "x", { private: true, title: "Mine" })];
    const { dbId } = await database(w);
    const ann = await w.caller(w.ann);
    const ben = await w.caller(w.ben);
    const { rowId } = await createRow(deps, ann, { databaseId: dbId, title: "Row", idempotencyKey: key() });
    await share(w, pageId, w.gus, "view");
    const both = async (caller: Caller, input: { pageId?: unknown; title?: unknown }, code: ToolError["code"], message?: RegExp) => {
      await refused(renamePage(deps, caller, { ...input, idempotencyKey: key() }), code, message);
      await refused(previewRename(deps, caller, input), code, message);
    };
    await both(ben, { pageId: theirs, title: "x" }, "not_found", /can't be changed/);
    await both(await w.caller(w.gus), { pageId, title: "x" }, "not_found", /can't be changed/);
    await both(await w.caller(w.ann, { privateAllowed: false }), { pageId: theirs, title: "x" }, "not_found");
    await both(await w.caller(w.ben, { level: "read" }), { pageId, title: "x" }, "level", /only read/);
    await both(ben, { pageId: rowId, title: "x" }, "invalid", /update_row/);
    for (const title of ["", "  \t".slice(0, 2), undefined, 7, "a\nb", "x".repeat(1_001)]) await both(ben, { pageId, title }, "invalid", /title/);
    await refused(previewRename(deps, ben, { pageId, title: "Plan" }), "invalid", /already has that title/);
    await refused(renamePage(deps, ben, { pageId, title: "x", was: "Older", idempotencyKey: key() }), "changed", /read it again/);
    await refused(renamePage(deps, ben, { pageId, title: "x" }), "invalid", /key/);
    expect((await getPage(deps, ann, { pageId })).page.title).toBe("Plan");
    expect((await getPage(deps, ann, { pageId: theirs })).page.title).toBe("Mine");
    expect((await actions(w.ws)).filter((a) => a.action === "rename_page")).toEqual([]);
  });

  it("an idempotency key used for another change is refused, and nothing is written", async () => {
    const w = await world();
    const ann = await w.caller(w.ann);
    const [a, b] = [await made(w, "a"), await made(w, "b")];
    const same = key();
    await movePage(deps, ann, { pageId: b, parentId: a, idempotencyKey: same });
    await refused(movePage(deps, ann, { pageId: b, parentId: null, idempotencyKey: same }), "invalid", /another change/);
    expect((await listPages(deps, ann, { parentId: a })).pages.map((p) => p.id)).toEqual([b]);
  });

  it("says pages can't be reached for now when the page service doesn't answer, or there's none", async () => {
    const w = await world();
    const pageId = await made(w);
    const ann = await w.caller(w.ann);
    await refused(getPage(away, ann, { pageId }), "unavailable");
    await refused(editPage({ pool, bodies: undefined }, ann, { pageId, place: "end", markdown: "x" }), "unavailable");
    await refused(getPage({ pool, bodies: undefined }, ann, { pageId }), "unavailable");
  });

  it("says what the page service said: a refusal reads as can't be changed, no answer as try again", async () => {
    const w = await world();
    const pageId = await made(w);
    const ann = await w.caller(w.ann);
    const real = deps.bodies!;
    const saying = (reason: string): ToolDeps => ({ pool, bodies: { ...real, edit: async () => ({ outcome: "refused", reason }) } satisfies ToolDeps["bodies"] });
    await refused(editPage(saying("you can only view it now"), ann, { pageId, place: "end", markdown: "x" }), "not_found", /can't be changed/);
    await refused(editPage(saying("the page service didn't answer"), ann, { pageId, place: "end", markdown: "x" }), "unavailable");
    const askedToEdit: string[] = [];
    const willing: ToolDeps = { pool, bodies: { ...real, edit: async (e) => (askedToEdit.push(e.pageId), { outcome: "edited" }) } };
    await share(w, pageId, w.gus, "view");
    await refused(editPage(willing, await w.caller(w.gus), { pageId, place: "end", markdown: "x" }), "not_found", /can't be changed/);
    expect(askedToEdit).toEqual([]);
    await refused(editPage(saying("the page service didn't save it"), ann, { pageId, place: "end", markdown: "x" }), "unavailable", /read the page/);
    const unread: ToolDeps = { pool, bodies: { ...real, read: async () => ({ outcome: "refused", reason: "revoked" }) } };
    await refused(getPage(unread, ann, { pageId }), "not_found");
  });

  it("refuses a change of more blocks than one change holds, writing nothing", async () => {
    const w = await world();
    const pageId = await made(w, "One");
    const ann = await w.caller(w.ann);
    await refused(editPage(deps, ann, { pageId, place: "end", markdown: Array.from({ length: 2_001 }, (_, i) => `p${i}`).join("\n\n") }), "invalid", /more blocks/);
    expect((await getPage(deps, ann, { pageId })).markdown).toBe("One");
  });

  it("an agent's mention of someone who isn't a member, or a page the person can't read, stays text", async () => {
    const w = await world();
    const hidden = await made(w, "hidden", { by: w.ben, private: true });
    const ann = await w.caller(w.ann);
    const pageId = await made(w, `Hi [@Out](fw-mention:user/${w.out}) and [@Ben](fw-mention:user/${w.ben}), see [@Secret](fw-mention:page/${hidden})`);
    const read = await getPage(deps, ann, { pageId });
    // Text is escaped as text: an "@" written back is never taken for a mention.
    expect(read.markdown).toBe(`Hi \\@Out and [\\@ben](fw-mention:user/${w.ben}), see \\@Secret`);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.notification WHERE page_id = $1", [pageId])).rows).toEqual([{ n: 0 }]);
  });
});

describe("edge cases", () => {
  it("a retried write with the same key does nothing twice, and is recorded once", async () => {
    const w = await world();
    const ann = await w.caller(w.ann);
    const same = key();
    const first = await createPage(deps, ann, { title: "Once", markdown: "x", idempotencyKey: same });
    const again = await createPage(deps, ann, { title: "Once", markdown: "x", idempotencyKey: same });
    expect(again.pageId).toBe(first.pageId);
    expect((await listPages(deps, ann, {})).pages.map((p) => p.title)).toEqual(["Once"]);
    expect(await actions(w.ws)).toHaveLength(1);
    // Retried after another page was made, it's still answered as the first, in its first place.
    const next = await made(w, "next", { title: "Next" });
    expect((await createPage(deps, ann, { title: "Once", markdown: "x", idempotencyKey: same })).pageId).toBe(first.pageId);
    expect((await listPages(deps, ann, {})).pages.map((p) => p.id)).toEqual([first.pageId, next]);
    // The same key from someone else is their own change.
    const other = await createPage(deps, await w.caller(w.ben), { title: "Once", markdown: "x", idempotencyKey: same });
    expect(other.pageId).not.toBe(first.pageId);
  });

  it("an empty page made, then written at the end, holds only what was written", async () => {
    const w = await world();
    const pageId = await made(w, "");
    const ann = await w.caller(w.ann);
    expect((await getPage(deps, ann, { pageId })).blocks).toHaveLength(1);
    await editPage(deps, ann, { pageId, place: "end", markdown: "First words" });
    expect((await getPage(deps, ann, { pageId })).markdown).toBe("First words");
  });

  it("replacing every block with nothing leaves one empty paragraph", async () => {
    const w = await world();
    const pageId = await made(w, "One\n\nTwo");
    const ann = await w.caller(w.ann);
    const read = await getPage(deps, ann, { pageId });
    await editPage(deps, ann, { pageId, place: { from: read.blocks[0]!.id, to: read.blocks[1]!.id, hashes: read.blocks.map((b) => b.hash) }, markdown: " \n" });
    const after = await getPage(deps, ann, { pageId });
    expect(after.blocks.map((b) => b.type)).toEqual(["paragraph"]);
    expect(after.markdown).toBe("");
  });

  it("writing what is already there changes nothing and keeps no version", async () => {
    const w = await world();
    const pageId = await made(w, "One");
    const ann = await w.caller(w.ann);
    const read = await getPage(deps, ann, { pageId });
    // Same text, but the reader gives it a new id: the block is replaced, so the page changes. Text after it doesn't.
    await editPage(deps, ann, { pageId, place: { from: read.blocks[0]!.id, hashes: [read.blocks[0]!.hash] }, markdown: "One" });
    expect((await getPage(deps, ann, { pageId })).markdown).toBe("One");
    const before = await versions(pageId);
    const blocks = (await getPage(deps, ann, { pageId })).blocks;
    await editPage(deps, ann, { pageId, place: "end", markdown: "" });
    await editPage(deps, ann, { pageId, place: { after: blocks[0]!.id, hashes: [blocks[0]!.hash] }, markdown: " \n " });
    expect((await getPage(deps, ann, { pageId })).blocks).toEqual(blocks);
    expect(await versions(pageId)).toEqual(before);
  });

  it("the page service answers same, and keeps nothing, for a change that leaves the page as it was", async () => {
    const w = await world();
    const pageId = await made(w, "One");
    const before = await versions(pageId);
    expect(await deps.bodies!.edit({ pageId, userId: w.ann, agent: CHAT, place: { end: true }, blocks: [] })).toEqual({ outcome: "same" });
    expect(await versions(pageId)).toEqual(before);
  });

  it("lists a database's rows only, not a page that somehow sits under it", async () => {
    const w = await world();
    const { dbId } = await database(w);
    const ann = await w.caller(w.ann);
    const { rowId } = await createRow(deps, ann, { databaseId: dbId, title: "Row", idempotencyKey: key() });
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, scope, title, sort_key, kind) VALUES ('p_stray_page_under_database', $1, $2, 'workspace', 'Stray', 'z', 'page')", [w.ws, dbId]);
    expect((await getRows(deps, ann, { databaseId: dbId })).rows.map((r) => r.id)).toEqual([rowId]);
  });

  it("takes a block out from between others when its place is given no text", async () => {
    const w = await world();
    const pageId = await made(w, "One\n\nTwo\n\nThree");
    const ann = await w.caller(w.ann);
    const [, two] = (await getPage(deps, ann, { pageId })).blocks;
    await editPage(deps, ann, { pageId, place: { from: two!.id, hashes: [two!.hash] }, markdown: "" });
    expect((await getPage(deps, ann, { pageId })).markdown).toBe("One\n\nThree");
  });

  it("a trash retried with the same key is answered as the first, though the page is in the trash now", async () => {
    const w = await world();
    const ann = await w.caller(w.ann);
    const pageId = await made(w);
    const { dbId } = await database(w);
    const { rowId } = await createRow(deps, ann, { databaseId: dbId, title: "Row", idempotencyKey: key() });
    const [k1, k2] = [key(), key()];
    expect(await trashPage(deps, ann, { pageId, idempotencyKey: k1 })).toEqual({ pageId });
    expect(await trashPage(deps, ann, { pageId, idempotencyKey: k1 })).toEqual({ pageId });
    expect(await trashRow(deps, ann, { rowId, idempotencyKey: k2 })).toEqual({ rowId });
    expect(await trashRow(deps, ann, { rowId, idempotencyKey: k2 })).toEqual({ rowId });
    expect((await actions(w.ws)).filter((a) => a.action.startsWith("trash"))).toHaveLength(2);
    // The same key for another page is another change; a new key for the trashed page finds it missing.
    const other = await made(w);
    await refused(trashPage(deps, ann, { pageId: other, idempotencyKey: k1 }), "invalid", /another change/);
    await refused(trashPage(deps, ann, { pageId, idempotencyKey: key() }), "not_found");
    // A guest's retry is answered too: their change is to their own row of guest_page.
    const shared = await made(w);
    await share(w, shared, w.gus, "edit");
    const gus = await w.caller(w.gus);
    const k3 = key();
    await trashPage(deps, gus, { pageId: shared, idempotencyKey: k3 });
    expect(await trashPage(deps, gus, { pageId: shared, idempotencyKey: k3 })).toEqual({ pageId: shared });
  });

  it("a rename retried with the same key is answered as the first and not made again, for a guest too; another under it is refused", async () => {
    const w = await world();
    const [pageId, shared] = [await made(w), await made(w)];
    await share(w, shared, w.gus, "edit");
    for (const [who, id] of [[w.ben, pageId], [w.gus, shared]] as const) {
      const caller = await w.caller(who);
      const k = key();
      const change = { pageId: id, title: "Ünïcødé 😀", was: "Plan", idempotencyKey: k };
      await renamePage(deps, caller, change);
      expect(await renamePage(deps, caller, change)).toEqual({ pageId: id });
      // Someone renames it since: the retry says done, and doesn't put the old change back.
      await renamePage(deps, await w.caller(w.ann), { pageId: id, title: "Since", idempotencyKey: key() });
      expect(await renamePage(deps, caller, change)).toEqual({ pageId: id });
      expect((await getPage(deps, caller, { pageId: id })).page.title).toBe("Since");
      await refused(renamePage(deps, caller, { ...change, title: "Other", was: "Since" }), "invalid", /another change/);
    }
    expect((await actions(w.ws)).filter((a) => a.action === "rename_page")).toHaveLength(4);
  });

  it("a title of exactly the most a title holds is taken", async () => {
    const w = await world();
    const ann = await w.caller(w.ann);
    const pageId = await made(w);
    await renamePage(deps, ann, { pageId, title: "x".repeat(1_000), idempotencyKey: key() });
    expect((await getPage(deps, ann, { pageId })).page.title).toHaveLength(1_000);
  });

  it("a page made with a key, then other text under the same key, is refused as another change", async () => {
    const w = await world();
    const ann = await w.caller(w.ann);
    const same = key();
    const { pageId } = await createPage(deps, ann, { title: "T", markdown: "first text", idempotencyKey: same });
    await refused(createPage(deps, ann, { title: "T", markdown: "entirely different", idempotencyKey: same }), "invalid", /another change/);
    expect((await getPage(deps, ann, { pageId })).markdown).toBe("first text");
    expect((await listPages(deps, ann, {})).pages).toHaveLength(1);
  });

  it("a move retried with the same key is answered as the first, and recorded once", async () => {
    const w = await world();
    const ann = await w.caller(w.ann);
    const [a, b, c] = [await made(w, "a"), await made(w, "b"), await made(w, "c")];
    await movePage(deps, ann, { pageId: c, parentId: a, idempotencyKey: "move-key-1" });
    await movePage(deps, ann, { pageId: b, parentId: a, idempotencyKey: "move-key-2" });
    await movePage(deps, ann, { pageId: b, parentId: a, idempotencyKey: "move-key-2" });
    expect((await listPages(deps, ann, { parentId: a })).pages.map((p) => p.id)).toEqual([c, b]);
    expect((await actions(w.ws)).filter((x) => x.action === "move_page")).toHaveLength(2);
  });

  it("a guest shared a page under one they can't see finds it at the top of their list", async () => {
    const w = await world();
    const parent = await made(w, "parent");
    const child = await made(w, "child", { parentId: parent });
    await share(w, child, w.gus, "view");
    expect((await listPages(deps, await w.caller(w.gus), {})).pages.map((p) => p.id)).toEqual([child]);
  });

  it("says a page has pages under it only when the person can read one of them", async () => {
    const w = await world();
    const parent = await made(w, "parent");
    const child = await made(w, "child", { parentId: parent });
    const ann = await w.caller(w.ann);
    const children = async () => (await listPages(deps, ann, {})).pages.map((p) => p.children);
    expect(await children()).toEqual([true]);
    await trashPage(deps, ann, { pageId: child, idempotencyKey: key() });
    expect(await children()).toEqual([false]);
  });

  it("a guest makes, moves and trashes pages under one they can edit, through their own rows", async () => {
    const w = await world();
    const [parent, other] = [await made(w, "parent"), await made(w, "other")];
    await share(w, parent, w.gus, "edit");
    await share(w, other, w.gus, "edit");
    const gus = await w.caller(w.gus);
    const { pageId } = await createPage(deps, gus, { parentId: parent, title: "Mine", markdown: "Hello", idempotencyKey: key() });
    expect((await listPages(deps, gus, { parentId: parent })).pages.map((p) => p.id)).toEqual([pageId]);
    await movePage(deps, gus, { pageId, parentId: other, idempotencyKey: key() });
    expect((await listPages(deps, gus, { parentId: other })).pages.map((p) => p.id)).toEqual([pageId]);
    await trashPage(deps, gus, { pageId, idempotencyKey: key() });
    expect((await listPages(deps, await w.caller(w.ann), { parentId: other })).pages).toEqual([]);
    // Not at the top level, which they can't edit.
    await refused(createPage(deps, gus, { title: "Top", idempotencyKey: key() }), "not_found");
  });

  it("a guest isn't told other guests' names, and can't mention them", async () => {
    const w = await world();
    const gil = `gil_t${n}`;
    await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, 'gil', $1 || '@example.test', true)`, [gil]);
    await pool.query("INSERT INTO app.profile (user_id, name) VALUES ($1, 'Gil Secret')", [gil]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'guest')", [w.ws, gil]);
    const pageId = await made(w, `Ask [@Gil](fw-mention:user/${gil}) or [@Ben](fw-mention:user/${w.ben})`);
    await share(w, pageId, w.gus, "edit");
    const gus = await w.caller(w.gus);
    const read = await getPage(deps, gus, { pageId });
    expect(read.markdown).not.toContain("Gil Secret");
    expect(read.markdown).toContain("[\\@ben]");
    await editPage(deps, gus, { pageId, place: "end", markdown: `[@Gil](fw-mention:user/${gil}) [@Ben](fw-mention:user/${w.ben})` });
    const after = (await getPage(deps, await w.caller(w.ann), { pageId })).markdown.split("\n\n").at(-1);
    expect(after).toBe(`\\@Gil [\\@ben](fw-mention:user/${w.ben})`);
  });

  it("a Unicode title and text round-trip, and a title of spaces is an untitled page", async () => {
    const w = await world();
    const ann = await w.caller(w.ann);
    const { pageId } = await createPage(deps, ann, { title: "Zoë 👩‍💻 שלום", markdown: "مرحبا *بالعالم*", idempotencyKey: key() });
    const read = await getPage(deps, ann, { pageId });
    expect(read.page.title).toBe("Zoë 👩‍💻 שלום");
    expect(read.markdown).toBe("مرحبا *بالعالم*");
    const blank = await createPage(deps, ann, { title: "   ", idempotencyKey: key() });
    expect((await getPage(deps, ann, { pageId: blank.pageId })).page.title).toBe("");
  });

  it("lists a full page of exactly the limit with no next, and one more with a next", async () => {
    const w = await world();
    const ann = await w.caller(w.ann);
    for (let i = 0; i < 3; i++) await made(w, "", { title: `P${i}` });
    expect((await listPages(deps, ann, { limit: 3 })).next).toBeNull();
    const two = await listPages(deps, ann, { limit: 2 });
    expect(two.next).not.toBeNull();
    expect((await listPages(deps, ann, { limit: 2, cursor: two.next })).pages).toHaveLength(1);
  });

  it("a move to the top level of a Private page stays in Private", async () => {
    const w = await world();
    const parent = await made(w, "p", { by: w.ben, private: true });
    const child = await made(w, "c", { by: w.ben, parentId: parent });
    const ben = await w.caller(w.ben);
    const later = [await made(w, "q", { by: w.ben, private: true }), await made(w, "r", { by: w.ben, private: true })];
    await movePage(deps, ben, { pageId: child, idempotencyKey: key() });
    expect((await pool.query("SELECT scope, parent_id FROM app.page WHERE id = $1", [child])).rows).toEqual([{ scope: "private", parent_id: null }]);
    // At the end of the person's Private pages, not placed by the workspace's.
    const mine = (await listPages(deps, ben, {})).pages.filter((p) => p.private).map((p) => p.id);
    expect(mine).toEqual([parent, ...later, child]);
  });

  it("records the token's name with an MCP action, and none with chat", async () => {
    const w = await world();
    await createPage(deps, await w.caller(w.ann, { agent: { via: "mcp", key: "t_1", name: "Laptop" } }), { title: "x", idempotencyKey: key() });
    await createPage(deps, await w.caller(w.ann), { title: "y", idempotencyKey: key() });
    expect((await pool.query("SELECT via, token_name FROM app.agent_action WHERE workspace_id = $1 ORDER BY at", [w.ws])).rows).toEqual([
      { via: "mcp", token_name: "Laptop" },
      { via: "chat", token_name: null },
    ]);
  });

  it("search names people in snippets as the person may know them, and leaves out Private pages where it must", async () => {
    const w = await world();
    const shared = await made(w, `zebra with [@Gus](fw-mention:user/${w.gus}) and [@Ben](fw-mention:user/${w.ben})`);
    const mine = await made(w, "zebra alone", { by: w.ben, private: true });
    await indexed(shared);
    await indexed(mine);
    const open = await search(deps, await w.caller(w.ben), { query: "zebra" });
    expect(open.results.map((r) => r.pageId).sort()).toEqual([shared, mine].sort());
    expect(open.results.find((r) => r.pageId === shared)?.snippet).toBe("zebra with @gus and @ben");
    const closed = await search(deps, await w.caller(w.ben, { privateAllowed: false }), { query: "zebra" });
    expect(closed.results.map((r) => r.pageId)).toEqual([shared]);
    await share(w, shared, w.gus, "view");
    const other = await w.caller(w.gus);
    expect((await search(deps, other, { query: "zebra" })).results.map((r) => r.snippet)).toEqual(["zebra with @gus and @ben"]);
  });
});

describe("edge cases: a page asked for in Private", () => {
  it("isn't made under a page the workspace sees, and a page that doesn't exist isn't found", async () => {
    const w = await world();
    const ann = await w.caller(w.ann);
    const { pageId: parentId } = await createPage(deps, ann, { title: "Shared", markdown: "", idempotencyKey: key() });
    await refused(createPage(deps, ann, { title: "x", markdown: "", parentId, private: true, idempotencyKey: key() }), "invalid", /isn't private/);
    await refused(getPage(deps, ann, { pageId: "p_none" }), "not_found");
  });
});

/** Pages a message names, as the words they were found by. */
const named = async (w: World, who: string, message: string, over = {}) => (await pagesNamed(pool, await w.caller(who, over), message)).map((n) => n.words);

describe("positive: pages a message names", () => {
  it("finds a title in any case, a database and a row, in the words the person wrote", async () => {
    const w = await world();
    const plan = await made(w, "x", { title: "Launch plan" });
    const db = `p_named_${w.ws}`;
    const row = `p_named_row_${w.ws}`;
    await w.upload(w.ann, [
      { op: "PUT", table: "page", id: db, data: { workspace_id: w.ws, parent_id: null, scope: "workspace", title: "Tasks", sort_key: "m", kind: "database" } },
      { op: "PUT", table: "page", id: row, data: { workspace_id: w.ws, parent_id: db, scope: "workspace", title: "Book venue", sort_key: "m", kind: "row" } },
    ]);
    expect(await pagesNamed(pool, await w.caller(w.ben), "Put BOOK VENUE from Tasks in the launch plan")).toEqual([
      { id: plan, kind: "page", words: "launch plan" },
      { id: row, kind: "row", words: "BOOK VENUE" },
      { id: db, kind: "database", words: "Tasks" },
    ]);
  });

  it("finds a title with its possessive, in curly quotes, and in a script without spaces", async () => {
    const w = await world();
    for (const title of ["Launch plan", "Bob's Page", "会議 メモ"]) await made(w, "x", { title });
    expect(await named(w, w.ben, "What is the launch plan's budget?")).toEqual(["launch plan"]);
    expect(await named(w, w.ben, "Read Bob’s Page, please")).toEqual(["Bob’s Page"]);
    expect(await named(w, w.ben, "会議 メモを読んで")).toEqual(["会議 メモ"]);
  });
});

describe("negative: pages a message names", () => {
  it("finds none the person can't read, may not have sent, or put in the trash", async () => {
    const w = await world();
    await made(w, "x", { title: "Secret plan", private: true });
    const mine = await made(w, "x", { title: "Diary notes", private: true, by: w.ben });
    const gone = await made(w, "x", { title: "Old plan" });
    await trashPage(deps, await w.caller(w.ann), { pageId: gone, idempotencyKey: key() });
    const message = "Secret plan, Diary notes, Old plan";
    expect((await pagesNamed(pool, await w.caller(w.ben), message)).map((n) => n.id)).toEqual([mine]);
    expect(await named(w, w.ben, message, { privateAllowed: false })).toEqual([]);
    expect(await named(w, w.gus, message)).toEqual([]);
  });

  it("doesn't take part of a word, or a one-word title written without its capitals, for a page", async () => {
    const w = await world();
    for (const title of ["Notes", "Art", "Plan B"]) await made(w, "x", { title });
    expect(await named(w, w.ben, "add notes on the start of Artful plan bees")).toEqual([]);
    expect(await named(w, w.ben, "add to Notes")).toEqual(["Notes"]);
  });

  it("writes no text on a database's page, previewed or applied", async () => {
    const w = await world();
    const db = `p_text_${w.ws}`;
    await w.upload(w.ann, [{ op: "PUT", table: "page", id: db, data: { workspace_id: w.ws, parent_id: null, scope: "workspace", title: "Tasks", sort_key: "m", kind: "database" } }]);
    const input = { pageId: db, place: "end", markdown: "x" };
    await refused(previewEdit(deps, await w.caller(w.ann), input), "invalid", /create_row/);
    await refused(editPage(deps, await w.caller(w.ann), { ...input, idempotencyKey: key() }), "invalid", /create_row/);
  });
});

describe("edge cases: pages a message names", () => {
  it("takes the longest title for the words it covers, a shorter one where it stands alone, and both of one name", async () => {
    const w = await world();
    for (const title of ["Launch Plan", "Plan", "Launch Plan"]) await made(w, "x", { title });
    expect(await named(w, w.ben, "Read the Launch Plan")).toEqual(["Launch Plan", "Launch Plan"]);
    expect(await named(w, w.ben, "Read the Launch Plan and the Plan")).toEqual(["Launch Plan", "Launch Plan", "Plan"]);
  });

  it("finds a title that is the whole message, ignores blank and one-letter titles, and stops at the most allowed", async () => {
    const w = await world();
    for (const title of ["", "  ", "A", "  Big plan  "]) await made(w, "x", { title });
    expect(await named(w, w.ben, "Big plan")).toEqual(["Big plan"]);
    expect(await named(w, w.ben, "A")).toEqual([]);
    const titles = Array.from({ length: MAX_NAMED + 1 }, (_, i) => `Team page ${i}`);
    for (const title of titles) await made(w, "x", { title });
    expect(await named(w, w.ben, titles.slice(1).join(", "))).toHaveLength(MAX_NAMED);
    expect(await named(w, w.ben, titles.join(", "))).toHaveLength(MAX_NAMED);
  });

  it("takes titles and messages as they are: marks a search would read, a NUL, and letters that change length in lower case", async () => {
    const w = await world();
    for (const title of ["100% plan_x", "Launch plan"]) await made(w, "x", { title });
    expect(await named(w, w.ben, "100% plan_x")).toEqual(["100% plan_x"]);
    expect(await named(w, w.ben, "1000 planyx")).toEqual([]);
    expect(await named(w, w.ben, "a\0b Launch plan")).toEqual(["Launch plan"]);
    expect(await named(w, w.ben, "İİ Launch plan")).toEqual(["Launch plan"]);
  });
});

describe("edge cases: pages of one title, and the open one", () => {
  it("tells at most two of a title, so many of one name leave room for the others", async () => {
    const w = await world();
    for (let i = 0; i < 6; i++) await made(w, "x", { title: "Meeting notes" });
    await made(w, "x", { title: "Tasks" });
    expect(await named(w, w.ben, "Add Meeting notes to Tasks")).toEqual(["Meeting notes", "Meeting notes", "Tasks"]);
  });

  it("leaves out the open page without giving it a place, and still doesn't take its title for a shorter one", async () => {
    const w = await world();
    const open = await made(w, "x", { title: "Launch Plan" });
    await made(w, "x", { title: "Plan" });
    const titles = Array.from({ length: MAX_NAMED }, (_, i) => `Team page ${i}`);
    for (const title of titles) await made(w, "x", { title });
    const caller = await w.caller(w.ben);
    expect(await pagesNamed(pool, caller, "Shorten the Launch Plan", open)).toEqual([]);
    expect(await pagesNamed(pool, caller, `Launch Plan, ${titles.join(", ")}`, open)).toHaveLength(MAX_NAMED);
  });

  it("finds titles whose own letters change length or shape in lower case", async () => {
    const w = await world();
    for (const title of ["İstanbul plan", "ΟΔΟΣ ΠΛΑΝ"]) await made(w, "x", { title });
    expect(await named(w, w.ben, "Read İstanbul plan and ΟΔΟΣ ΠΛΑΝ")).toEqual(["İstanbul plan", "ΟΔΟΣ ΠΛΑΝ"]);
  });
});

describe("negative: text moved from a page that is Private now", () => {
  it("isn't put where others see it, is put in Private, and says nothing of someone else's page", async () => {
    const w = await world();
    const ben = await w.caller(w.ben);
    const from = await made(w, "x", { by: w.ben, private: true });
    const theirs = await made(w, "x", { private: true });
    await refused(createPage(deps, ben, { title: "T", markdown: "Words", from, idempotencyKey: key() }), "invalid", /Private pages now/);
    expect((await createPage(deps, ben, { title: "T", markdown: "Words", from, private: true, idempotencyKey: key() })).pageId).toBeTruthy();
    expect((await createPage(deps, ben, { title: "T", markdown: "Words", from: theirs, idempotencyKey: key() })).pageId).toBeTruthy();
    expect((await createPage(deps, ben, { title: "T", markdown: "Words", from: await made(w), idempotencyKey: key() })).pageId).toBeTruthy();
  });
});

/** A page showing a picture and a file added to another page, as a copy between pages leaves them (decision 0159). */
async function withCopies() {
  const w = await world();
  const from = await made(w, "from", { title: "From" });
  const to = await made(w, "One", { title: "To" });
  const ids = [`a_pic${"p".repeat(18)}${n}`, `a_doc${"d".repeat(18)}${n}`, `a_own${"o".repeat(18)}${n}`] as const;
  for (const [i, id] of ids.entries())
    await pool.query("INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name) VALUES ($1, $2, $3, $4, 7, 'image/png', $5)", [id, w.ws, i === 2 ? to : from, String(i).repeat(64), `f${i}.png`]);
  const bodies = syncBodies({ url: sync.url, secret: DEV_SECRET, timeoutMs: 10_000 });
  const read = await bodies.read({ pageId: to, userId: w.ann });
  if (read.outcome !== "read") throw new Error("unreadable");
  const doc = {
    ...read.doc,
    content: [...(read.doc.content ?? []), { type: "image", attrs: { id: "b_pic", attachmentId: ids[0], url: null, alt: "a view" } }, { type: "file", attrs: { id: "b_doc", attachmentId: ids[1], name: "deal.pdf", size: 7 } }],
  };
  expect((await bodies.restore({ pageId: to, userId: w.ann, doc, by: { via: "restore", key: "k" } as never })).outcome).toBe("restored");
  const now = async () => {
    const again = await bodies.read({ pageId: to, userId: w.ann });
    return again.outcome === "read" ? (again.doc.content ?? []).map((b) => [b.type, b.attrs?.["attachmentId"] ?? null]) : [];
  };
  return { w, from, to, ids, now, caller: await w.caller(w.ann) };
}
/** Rewrites every block of a page with what a model would send back of it. */
async function rewrite(caller: Caller, pageId: string, change: (markdown: string) => string) {
  const read = await getPage(deps, caller, { pageId });
  await editPage(deps, caller, { pageId, place: { from: read.blocks[0]!.id, to: read.blocks.at(-1)!.id, hashes: read.blocks.map((b) => b.hash) }, markdown: change(read.markdown) });
}

describe("positive: files copied from another page (decision 0159)", () => {
  it("keeps a picture and a file the page shows already when it rewrites it, whether their own page is there or not", async () => {
    const { w, from, to, ids, now, caller } = await withCopies();
    await rewrite(caller, to, (m) => m.replace("One", "Two"));
    expect(await now()).toEqual([["paragraph", null], ["image", ids[0]], ["file", ids[1]]]);
    await pool.query("DELETE FROM app.page WHERE id = $1", [from]);
    await rewrite(caller, to, (m) => m.replace("Two", "Three"));
    expect(await now()).toEqual([["paragraph", null], ["image", ids[0]], ["file", ids[1]]]);
    expect((await getPage(deps, await w.caller(w.ben), { pageId: to })).markdown).toContain("Three");
  });
});

describe("negative: files copied from another page (decision 0159)", () => {
  it("won't add another page's file that this page doesn't show", async () => {
    const { w, caller, ids } = await withCopies();
    const bare = await made(w, "Bare", { title: "Bare" });
    await editPage(deps, caller, { pageId: bare, place: "end", markdown: `[deal](fw-file:${ids[1]})` });
    const read = await deps.bodies!.read({ pageId: bare, userId: w.ann });
    expect(JSON.stringify(read)).not.toContain(ids[1]);
  });
});

describe("edge cases: files copied from another page (decision 0159)", () => {
  it("keeps the words of a file whose record is gone, and still adds the page's own", async () => {
    const { to, ids, now, caller } = await withCopies();
    await pool.query("DELETE FROM app.attachment WHERE id = ANY($1)", [[ids[0], ids[1]]]);
    await rewrite(caller, to, (m) => `${m}\n\n[mine](fw-file:${ids[2]})`);
    expect(await now()).toEqual([["paragraph", null], ["image", ids[0]], ["file", ids[1]], ["file", ids[2]]]);
  });
});
