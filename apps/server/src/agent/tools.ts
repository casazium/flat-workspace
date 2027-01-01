import type { Role } from "@workspace/access";
import type { NamedPage } from "@workspace/ai";
import { loadPageAccess, READABLE_PAGES_SQL } from "@workspace/db/access";
import { parseDoc } from "@workspace/editor";
import { readable, writeMarkdown, type Loss } from "@workspace/export";
import { readAgentMarkdown, type AgentLookup, type ProseMirrorJson, type ReportItem } from "@workspace/import";
import type { Property, View } from "@workspace/schema";
import type { NumberStyle } from "@workspace/schema/numbers";
import { DIGITS, keyAfter, MAX_KEY_LENGTH } from "@workspace/schema/order";
import { storedBody } from "@workspace/sync/body";
import type { AgentNote } from "@workspace/tokens";
import { createHash } from "node:crypto";
import type pg from "pg";
import type { Bodies } from "../imports/bodies.ts";
import { search as searchWorkspace } from "../search/route.ts";
import { applyUpload, type Result } from "../upload/apply.ts";
import { canonical, hashOp, type Op, type Table } from "../upload/parse.ts";
import { DELETED_OPTION, matching, readCells, storedCells } from "./cells.ts";
import { blockHash, place as placeBlocks, type Block, type Place } from "./blocks.ts";
import { propertyOf, readTable, TableProblem, type Table as ReadTable, type TableColumn } from "./table.ts";

/**
 * The tools chat and the MCP server share (docs/design/m6-ai-mcp.md, "One layer of tools, two front doors"; M6 PR 2b;
 * decision 0081): functions of (caller, input) that check access as the screens do and return plain data. Every call
 * runs as the person, with their role now: `callerOf` is looked up for each call, so removing a member or revoking
 * their token stops the next one.
 *
 * Page text is read through the page service, so a read sees what was just written, and written through it as the
 * person (`Bodies.edit`), so the update gate applies and the change is kept in history as the agent's. Pages and rows
 * are written through the same upload path as the person's own device, with operation ids made from the caller's
 * idempotency key, so a retried call does nothing twice, and each is recorded in `app.agent_action`.
 *
 * A page the person can't reach and one that doesn't exist get the same answer.
 */

/** What a token or a chat may do: read; read and write; read, write and trash. */
export type ToolLevel = "read" | "write" | "trash";

export type Caller = {
  readonly userId: string;
  readonly workspaceId: string;
  readonly role: Role;
  readonly level: ToolLevel;
  /** How the agent was reached, for history and the activity list. */
  readonly agent: AgentNote;
  /**
   * Whether the person's Private pages may be read and changed: not when the workspace's own key or endpoint is used,
   * where an admin could read what is sent, unless the person has said so (question 2).
   */
  readonly privateAllowed: boolean;
};

export type ToolErrorCode = "not_found" | "invalid" | "changed" | "level" | "unavailable";

export class ToolError extends Error {
  override name = "ToolError";
  readonly code: ToolErrorCode;
  constructor(code: ToolErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type ToolDeps = { readonly pool: pg.Pool; readonly bodies: Pick<Bodies, "read" | "edit"> | undefined };

const MISSING = (what = "page") => new ToolError("not_found", `that ${what} doesn't exist or can't be reached`);
const UNCHANGEABLE = (what = "page") => new ToolError("not_found", `that ${what} doesn't exist or can't be changed`);
/** A database's page shows its rows, so text written there would be seen by nobody. */
const NO_TEXT = () => new ToolError("invalid", "that is a database, which has rows and no text: add a row with create_row, or change one with update_row");
const NO_SERVICE = () => new ToolError("unavailable", "pages can't be read or changed right now; try again shortly");

/** At most this many pages or rows in one list, and as many when the caller names no number. */
export const MAX_LIST = 100;
/** The most of one list, in characters of JSON: past it the list ends early, so chat never cuts one in the middle. */
export const MAX_LIST_CHARS = 50_000;

/** As much of a list as fits in MAX_LIST_CHARS: one always, or one longer than that could never be passed. */
function fitting<T>(items: readonly T[]): T[] {
  let chars = 0;
  const shown = items.findIndex((item, i) => (chars += JSON.stringify(item).length + 1) > MAX_LIST_CHARS && i > 0);
  return shown === -1 ? [...items] : items.slice(0, shown);
}
/** The longest Markdown a write takes, in UTF-16 units. */
export const MAX_MARKDOWN = 200_000;
/** An idempotency key: what the caller sends so a retry does nothing twice. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,100}$/;
const ID = /^\S{1,200}$/;
export const MAX_TITLE = 1_000;

/**
 * The person as they are now in the workspace, or a ToolError: someone removed, or never a member, can do nothing.
 * Members and guests may use tools; what each may reach is the same as on their screens.
 */
export async function callerOf(pool: pg.Pool, who: Omit<Caller, "role">): Promise<Caller> {
  const { rows } = await pool.query<{ role: Role }>("SELECT role FROM app.workspace_member WHERE workspace_id = $1 AND user_id = $2 AND removed_at IS NULL", [who.workspaceId, who.userId]);
  const role = rows[0]?.role;
  if (role === undefined) throw new ToolError("not_found", "you're not a member of that workspace");
  return { ...who, role };
}

const needs = (caller: Caller, level: "write" | "trash") => {
  if (caller.level === "read" || (level === "trash" && caller.level !== "trash")) {
    throw new ToolError("level", level === "trash" ? "this connection can't move things to the trash" : "this connection can only read");
  }
};

type PageRow = { id: string; title: string; kind: "page" | "database" | "row"; parent_id: string | null; scope: "workspace" | "private"; icon: string | null };

/** The page, if the person may reach it at `level` through this caller; otherwise a ToolError that doesn't say which. */
async function reach(pool: pg.Pool, caller: Caller, pageId: unknown, level: "view" | "edit", what = "page"): Promise<PageRow> {
  const missing = level === "view" ? MISSING(what) : UNCHANGEABLE(what);
  if (typeof pageId !== "string" || !ID.test(pageId)) throw missing;
  const { rows } = await pool.query<PageRow & { workspace_id: string; trashed: boolean }>(
    "SELECT id, title, kind, parent_id, scope, icon, workspace_id, trashed_at IS NOT NULL AS trashed FROM app.page WHERE id = $1",
    [pageId],
  );
  const page = rows[0];
  if (page === undefined || page.workspace_id !== caller.workspaceId || page.trashed || (page.scope === "private" && !caller.privateAllowed)) throw missing;
  const access = await loadPageAccess(pool, caller.userId, pageId);
  if (access === "none" || (level === "edit" && access !== "edit")) throw missing;
  return { id: page.id, title: page.title, kind: page.kind, parent_id: page.parent_id, scope: page.scope, icon: page.icon };
}

/**
 * The pages of the workspace the caller may read, as a WITH item named `readable`, with what is asked of them. Read them
 * from it, and never join it with app.page: right after an import Postgres takes thousands of pages for a few, and may
 * then compare every page with every readable one (decision 0168).
 */
const READABLE = (caller: Caller) =>
  `readable AS MATERIALIZED (SELECT p.id, p.kind, p.title, p.icon, p.parent_id, p.scope, p.sort_key FROM (${READABLE_PAGES_SQL}) r JOIN app.page p ON p.id = r.id WHERE ${caller.privateAllowed ? "true" : "p.scope = 'workspace'"})`;

/** Names the person may know: members' names in the workspace (a guest not told of other guests), readable pages' titles. */
async function namesFor(pool: pg.Pool, caller: Caller, users: readonly string[], pages: readonly string[]) {
  const people = await pool.query<{ user_id: string; name: string | null; role: Role }>(
    "SELECT user_id, name, role FROM app.workspace_member WHERE workspace_id = $1 AND removed_at IS NULL AND user_id = ANY($2)",
    [caller.workspaceId, users],
  );
  const named = new Map(people.rows.filter((p) => !(caller.role === "guest" && p.role === "guest" && p.user_id !== caller.userId)).map((p) => [p.user_id, p.name ?? ""]));
  const titled = await pool.query<{ id: string; title: string }>(`WITH ${READABLE(caller)} SELECT p.id, p.title FROM readable p WHERE p.id = ANY($3)`, [
    caller.workspaceId,
    caller.userId,
    pages,
  ]);
  const titles = new Map(titled.rows.map((r) => [r.id, r.title]));
  return { users: named, pages: titles };
}

/** At most this many pages are told as named in one message, and this many of one title. */
export const MAX_NAMED = 5;
export const MAX_SAME_TITLE = 2;
/** Phones write curly quotes where a title may have straight ones, and Postgres takes no NUL. The length stays the same. */
const plain = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replaceAll("\0", " ");
/** Letter by letter: the few that change length in lower case stay as written, or every place after them would be out. */
const lowered = (text: string) => [...text].map((c) => (c.toLowerCase().length === c.length ? c.toLowerCase() : c)).join("");
const wordsOf = new Intl.Segmenter(undefined, { granularity: "word" });

/**
 * The pages, databases and rows whose titles a message says (decision 0142), among those the person may read, longest
 * title first: "Launch plan" is that page, not also one called "Plan". A title counts where it stands as whole words.
 * One of a single word must be written with its capitals, as a name is: a page called "Notes" isn't meant by "add notes".
 * The page the person has `open` is told already, so it isn't among them, though its title still stands for it alone.
 */
export async function pagesNamed(pool: pg.Pool, caller: Caller, message: string, open: string | null = null): Promise<NamedPage[]> {
  const said = plain(message);
  const { rows } = await pool.query<{ id: string; title: string; kind: NamedPage["kind"] }>(
    `WITH ${READABLE(caller)},
      titled AS (SELECT p.id, p.kind, btrim(p.title) AS title, lower(translate(btrim(p.title), '‘’“”', '''''""')) AS find FROM readable p),
      said AS (SELECT *, row_number() OVER (PARTITION BY find ORDER BY id = $4 DESC, id) AS n FROM titled WHERE length(title) >= 2 AND strpos(lower($3), find) > 0)
      SELECT id, title, kind FROM said WHERE n <= ${MAX_SAME_TITLE} ORDER BY length(title) DESC, find, n LIMIT 200`,
    [caller.workspaceId, caller.userId, said, open ?? ""],
  );
  const edges = new Set([said.length]);
  for (const { index, segment } of wordsOf.segment(said)) {
    edges.add(index);
    // "The Launch plan's budget" says Launch plan.
    if (/'s$/i.test(segment)) edges.add(index + segment.length - 2);
  }
  const lower = lowered(said);
  const taken: Array<{ from: number; to: number; title: string }> = [];
  const named: NamedPage[] = [];
  for (const { id, title: written, kind } of rows) {
    const title = plain(written);
    const single = [...wordsOf.segment(title)].filter((s) => s.isWordLike).length < 2;
    const [text, find] = single ? [said, title] : [lower, lowered(title)];
    for (let from = text.indexOf(find); from !== -1; from = text.indexOf(find, from + 1)) {
      const to = from + find.length;
      if (!edges.has(from) || !edges.has(to)) continue;
      // Words already said to be another page's; two pages of one title are both told.
      if (taken.some((t) => from < t.to && t.from < to && t.title !== lowered(title))) continue;
      taken.push({ from, to, title: lowered(title) });
      if (id !== open) named.push({ id, kind, words: message.slice(from, to) });
      break;
    }
    if (named.length === MAX_NAMED) break;
  }
  return named;
}

/** Every person and page a document names, and the images and attachments it shows. */
function namedIn(doc: unknown) {
  const users = new Set<string>();
  const pages = new Set<string>();
  const images = new Set<string>();
  const files = new Map<string, { name: string; size: number | null }>();
  const walk = (node: unknown) => {
    if (node === null || typeof node !== "object") return;
    const { type, attrs, content } = node as { type?: unknown; attrs?: Record<string, unknown>; content?: unknown };
    if (type === "mention" && typeof attrs?.["targetId"] === "string") {
      if (attrs["kind"] === "user") users.add(attrs["targetId"]);
      if (attrs["kind"] === "page") pages.add(attrs["targetId"]);
    }
    if (type === "pageLink" && typeof attrs?.["pageId"] === "string") pages.add(attrs["pageId"]);
    if (type === "image" && typeof attrs?.["url"] === "string") images.add(attrs["url"]);
    if ((type === "image" || type === "file") && typeof attrs?.["attachmentId"] === "string") {
      const name = attrs[type === "file" ? "name" : "alt"];
      files.set(attrs["attachmentId"], { name: typeof name === "string" ? name : "", size: typeof attrs["size"] === "number" ? attrs["size"] : null });
    }
    if (Array.isArray(content)) content.forEach(walk);
  };
  walk(doc);
  return { users, pages, images, files };
}

/**
 * Reads a model's Markdown as blocks. What the reader may turn back into mentions, links and attachments is only what
 * the person could make themselves: it is read once to learn which ids the text names, those are looked up together,
 * and it is read again with the answers.
 */
async function readMarkdown(pool: pg.Pool, caller: Caller, pageId: string | null, current: unknown, markdown: string) {
  const asked = { ids: new Set<string>(), files: new Set<string>() };
  readAgentMarkdown(markdown, {
    page: (id) => (asked.ids.add(id), null),
    user: (id) => (asked.ids.add(id), false),
    attachment: (id) => (asked.files.add(id), null),
    image: () => false,
  });
  const ids = [...asked.ids];
  const names = await namesFor(pool, caller, ids, ids);
  // A person mentions the workspace's members, and the guests they may know of.
  const members = await pool.query<{ user_id: string }>("SELECT user_id FROM app.workspace_member WHERE workspace_id = $1 AND removed_at IS NULL AND role <> 'guest' AND user_id = ANY($2)", [
    caller.workspaceId,
    ids,
  ]);
  const mentionable = new Set([...members.rows.map((r) => r.user_id), ...names.users.keys()]);
  const own =
    pageId === null || asked.files.size === 0
      ? new Map<string, { name: string; size: number | null }>()
      : new Map(
          (await pool.query<{ id: string; name: string; size: string }>("SELECT id, name, size FROM app.attachment WHERE page_id = $1 AND id = ANY($2)", [pageId, [...asked.files]])).rows.map((r) => [
            r.id,
            { name: r.name, size: Number(r.size) },
          ]),
        );
  // A file the page shows already stays, whichever page it was added to (decision 0159).
  const { images, files } = namedIn(current);
  const lookup: AgentLookup = {
    page: (id) => names.pages.get(id) ?? null,
    user: (id) => mentionable.has(id),
    attachment: (id) => own.get(id) ?? files.get(id) ?? null,
    image: (url) => images.has(url),
  };
  return readAgentMarkdown(markdown, lookup);
}

const readBody = async (deps: ToolDeps, caller: Caller, pageId: string): Promise<ProseMirrorJson> => {
  if (deps.bodies === undefined) throw NO_SERVICE();
  const read = await deps.bodies.read({ pageId, userId: caller.userId });
  if (read.outcome !== "read") throw read.reason === "the page service didn't answer" ? NO_SERVICE() : MISSING();
  return read.doc;
};

// ---- Reading -------------------------------------------------------------------------------------------------------

export type Whoami = { user: { id: string; name: string | null }; workspace: { id: string; name: string }; role: Role; level: ToolLevel };

export async function whoami({ pool }: ToolDeps, caller: Caller): Promise<Whoami> {
  const { rows } = await pool.query<{ name: string | null; workspace: string }>(
    "SELECT m.name, w.name AS workspace FROM app.workspace_member m JOIN app.workspace w ON w.id = m.workspace_id WHERE m.workspace_id = $1 AND m.user_id = $2",
    [caller.workspaceId, caller.userId],
  );
  const row = rows[0];
  if (row === undefined) throw new ToolError("not_found", "you're not a member of that workspace");
  return { user: { id: caller.userId, name: row.name }, workspace: { id: caller.workspaceId, name: row.workspace }, role: caller.role, level: caller.level };
}

export type Found = { pageId: string; title: string; kind: "page" | "database" | "row"; blockId: string | null; snippet: string };

export async function search({ pool }: ToolDeps, caller: Caller, input: { query?: unknown }): Promise<{ results: Found[]; preparing: boolean }> {
  if (typeof input.query !== "string" || input.query.trim() === "") throw new ToolError("invalid", "search needs some words");
  const answer = await searchWorkspace(pool, caller.workspaceId, caller.userId, input.query);
  let results = answer.results;
  if (!caller.privateAllowed && results.length > 0) {
    const shared = await pool.query<{ id: string }>("SELECT id FROM app.page WHERE id = ANY($1) AND scope = 'workspace'", [results.map((r) => r.pageId)]);
    const ok = new Set(shared.rows.map((r) => r.id));
    results = results.filter((r) => ok.has(r.pageId));
  }
  const mentioned = results.flatMap((r) => r.snippet.flatMap((s) => ("mention" in s ? [s.mention.id] : [])));
  const names = await namesFor(pool, caller, mentioned, mentioned);
  const text = (r: (typeof results)[number]) =>
    r.snippet
      .map((s) => {
        if (!("mention" in s)) return s.text;
        const name = s.mention.kind === "user" ? names.users.get(s.mention.id) : s.mention.kind === "page" ? names.pages.get(s.mention.id) : s.mention.id;
        return `@${name ?? "someone"}`;
      })
      .join("");
  return { results: results.map((r) => ({ pageId: r.pageId, title: r.title, kind: r.kind, blockId: r.blockId, snippet: text(r) })), preparing: answer.preparing };
}

export type Listed = { id: string; title: string; kind: "page" | "database"; parentId: string | null; private: boolean; children: boolean };
type Cursor = { key: string; id: string };
/** `of`: what the list was of, where only some of it was asked for. */
const encodeCursor = (c: Cursor, of?: string) => Buffer.from(JSON.stringify([c.key, c.id, ...(of === undefined ? [] : [of])])).toString("base64url");
/** What a cursor's list was of; undefined for one of everything. */
const listOf = (value: unknown): unknown => (value === undefined || value === null ? undefined : (JSON.parse(Buffer.from(String(value), "base64url").toString("utf8")) as unknown[])[2]);
function decodeCursor(value: unknown): Cursor | null {
  if (value === undefined || value === null) return null;
  try {
    const [key, id] = JSON.parse(Buffer.from(String(value), "base64url").toString("utf8")) as unknown[];
    if (typeof key === "string" && typeof id === "string") return { key, id };
  } catch {
    // Falls through to the refusal.
  }
  throw new ToolError("invalid", "that cursor isn't one this list gave");
}
const limitOf = (value: unknown, max = MAX_LIST): number => {
  if (value === undefined || value === null) return max;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw new ToolError("invalid", `limit is a whole number from 1 to ${max}`);
  return value;
};

/**
 * The pages under `parentId`, or, with none, those at the top of what the person can see: pages whose parent they
 * can't read, or that have none. Rows are listed by getRows.
 */
export async function listPages(deps: ToolDeps, caller: Caller, input: { parentId?: unknown; cursor?: unknown; limit?: unknown }): Promise<{ next: string | null; pages: Listed[] }> {
  const limit = limitOf(input.limit);
  const after = decodeCursor(input.cursor);
  const parent = input.parentId === undefined || input.parentId === null ? null : (await reach(deps.pool, caller, input.parentId, "view")).id;
  const { rows } = await deps.pool.query<PageRow & { sort_key: string; children: boolean }>(
    // Whether each has pages under it is asked only of the ones listed, after the limit; `IN (readable)` is hashed once.
    `WITH ${READABLE(caller)},
     listed AS (
       SELECT p.id, p.title, p.kind, p.parent_id, p.scope, p.icon, p.sort_key
         FROM readable p
        WHERE p.kind <> 'row'
          AND CASE WHEN $3::text IS NULL THEN p.parent_id IS NULL OR p.parent_id NOT IN (SELECT id FROM readable) ELSE p.parent_id = $3 END
          AND ($4::text IS NULL OR (p.sort_key COLLATE "C", p.id COLLATE "C") > ($4 COLLATE "C", $5 COLLATE "C"))
        ORDER BY p.sort_key COLLATE "C", p.id COLLATE "C" LIMIT $6)
     SELECT l.*, l.id IN (SELECT parent_id FROM readable WHERE kind <> 'row' AND parent_id IS NOT NULL) AS children
       FROM listed l ORDER BY l.sort_key COLLATE "C", l.id COLLATE "C"`,
    [caller.workspaceId, caller.userId, parent, after?.key ?? null, after?.id ?? null, limit + 1],
  );
  const pages = fitting<Listed>(rows.slice(0, limit).map((r) => ({ id: r.id, title: r.title, kind: r.kind as Listed["kind"], parentId: r.parent_id, private: r.scope === "private", children: r.children })));
  const last = rows[pages.length - 1];
  return { next: rows.length > pages.length && last !== undefined ? encodeCursor({ key: last.sort_key, id: last.id }) : null, pages };
}

export type ReadPage = {
  page: { id: string; title: string; kind: "page" | "database" | "row"; parentId: string | null };
  /** What to read instead, for a database, which has no text. */
  note?: string;
  markdown: string;
  /** The page's top-level blocks: their ids and hashes name a place for a change. */
  blocks: Array<{ id: string | null; hash: string; type: string }>;
  /** What the Markdown can't show of the page. */
  lost: Loss[];
};

/** A page's text as `getPage` reads it, with each top-level block's own Markdown. */
export async function readBlocks(deps: ToolDeps, caller: Caller, input: { pageId?: unknown }): Promise<{ page: ReadPage["page"]; blocks: Array<{ id: string | null; hash: string; type: string; markdown: string }> }> {
  const { texts, ...read } = await readPage(deps, caller, input);
  return { page: read.page, blocks: read.blocks.map((b, i) => ({ ...b, markdown: texts[i]! })) };
}

export async function getPage(deps: ToolDeps, caller: Caller, input: { pageId?: unknown }): Promise<ReadPage> {
  const { texts: _texts, ...read } = await readPage(deps, caller, input);
  return read;
}

async function readPage(deps: ToolDeps, caller: Caller, input: { pageId?: unknown }): Promise<ReadPage & { texts: string[] }> {
  const page = await reach(deps.pool, caller, input.pageId, "view");
  const read = { id: page.id, title: page.title, kind: page.kind, parentId: page.parent_id };
  if (page.kind === "database") return { page: read, note: "This is a database, which has rows and no text. Read its properties with get_database, its rows with get_rows, and totals and counts with summarize_rows.", markdown: "", blocks: [], lost: [], texts: [] };
  const doc = await readBody(deps, caller, page.id);
  const named = namedIn(doc);
  const names = await namesFor(deps.pool, caller, [...named.users], [...named.pages]);
  const written = writeMarkdown(parseDoc(doc), { user: (id) => names.users.get(id) ?? null, page: (id) => names.pages.get(id) ?? null });
  const content = ((doc as { content?: Block[] }).content ?? []) as Block[];
  return {
    page: read,
    markdown: written.markdown,
    blocks: content.map((b, i) => ({ id: written.blocks[i]?.id ?? null, hash: blockHash(b), type: b.type })),
    lost: [...written.lost],
    texts: content.map((_, i) => written.blocks[i]?.markdown ?? ""),
  };
}

export type DatabaseView = { database: { id: string; title: string }; properties: Array<{ id: string; name: string; type: string; options?: Array<{ id: string; name: string }> }> };

async function databaseOf(pool: pg.Pool, caller: Caller, databaseId: unknown, level: "view" | "edit"): Promise<PageRow> {
  const page = await reach(pool, caller, databaseId, level, "database");
  if (page.kind !== "database") throw level === "view" ? MISSING("database") : UNCHANGEABLE("database");
  return page;
}

async function propertiesOf(pool: pg.Pool, databaseId: string): Promise<Array<{ id: string; property: Property }>> {
  const { rows } = await pool.query<{ id: string; property: Property }>("SELECT id, property FROM app.database_property WHERE database_id = $1 ORDER BY position COLLATE \"C\", id", [databaseId]);
  return rows.filter((r) => r.property.deletedAt === null);
}

/** A database's properties, with the options a select offers: rows' cells hold option ids. */
export async function getDatabase({ pool }: ToolDeps, caller: Caller, input: { databaseId?: unknown }): Promise<DatabaseView> {
  const database = await databaseOf(pool, caller, input.databaseId, "view");
  const properties = (await propertiesOf(pool, database.id)).map(({ id, property }) => {
    const options = "options" in property ? (property.options as Array<{ id: string; name: string }>).map((o) => ({ id: o.id, name: o.name })) : undefined;
    return { id, name: property.name, type: property.type, ...(options === undefined ? {} : { options }) };
  });
  return { database: { id: database.id, title: database.title }, properties };
}

export type RowView = { id: string; title: string; cells: Record<string, unknown> };

/** What a list of rows says when there are more: a small model took the first ones for all of them (decision 0163). */
const MORE_ROWS = "These are only some of the rows: `total` says how many there are. Call get_rows again with cursor set to `next` for more. For a sum, an average, the lowest, the highest or a count, call summarize_rows, which reads every row.";
/** The same for the rows that meet the conditions asked for (decision 0181). */
const MATCHING = "Only the rows that match `where` are here, and `total` counts only those. For more of them, give the same `where` again.";
const NONE_MATCH = "No row matches `where`.";
const LAST_ROWS = "These are the last of the rows, and the lists before this one had the others: `total` says how many there are. Don't call get_rows again.";

/**
 * A database's rows with their stored values: formulas, rollups and relations are computed on devices, and aren't here.
 * With `where`, only those that meet its conditions; with `named`, their values in the words a person reads (0181).
 */
export async function getRows(
  { pool }: ToolDeps,
  caller: Caller,
  input: { databaseId?: unknown; where?: unknown; cursor?: unknown; limit?: unknown },
  named = false,
): Promise<{ total: number; next: string | null; note?: string; rows: RowView[] }> {
  const database = await databaseOf(pool, caller, input.databaseId, "view");
  const limit = limitOf(input.limit);
  const after = decodeCursor(input.cursor);
  const of = Array.isArray(input.where) && input.where.length > 0 ? createHash("sha256").update(canonical(input.where)).digest("base64url").slice(0, 16) : undefined;
  if (after !== null && listOf(input.cursor) !== of) throw new ToolError("invalid", "that cursor goes with another list: call again with the same `where` as the list it came from");
  const properties = named || input.where !== undefined ? await propertiesOf(pool, database.id) : [];
  const [listed, all] = [await matching(pool, caller, properties, input.where, 7), await matching(pool, caller, properties, input.where, 4)];
  const { rows } = await timed<{ id: string; title: string; sort_key: string; cells: Record<string, unknown> | null }>(
    pool,
    `WITH ${READABLE(caller)}
     SELECT p.id, p.title, p.sort_key, v.cells FROM readable p LEFT JOIN app.row_values v ON v.id = p.id
      WHERE p.parent_id = $3 AND p.kind = 'row'
        AND ($4::text IS NULL OR (p.sort_key COLLATE "C", p.id COLLATE "C") > ($4 COLLATE "C", $5 COLLATE "C"))
        AND ${listed?.sql ?? "true"}
      ORDER BY p.sort_key COLLATE "C", p.id COLLATE "C" LIMIT $6`,
    [caller.workspaceId, caller.userId, database.id, after?.key ?? null, after?.id ?? null, limit + 1, ...(listed?.values ?? [])],
  );
  const counted = await timed<{ total: number }>(
    pool,
    `WITH ${READABLE(caller)} SELECT count(*)::int AS total FROM readable p${all === null ? "" : " LEFT JOIN app.row_values v ON v.id = p.id"} WHERE p.parent_id = $3 AND p.kind = 'row' AND ${all?.sql ?? "true"}`,
    [caller.workspaceId, caller.userId, database.id, ...(all?.values ?? [])],
  );
  const page = rows.slice(0, limit);
  const cells = named ? await readCells(pool, caller, properties, page.map((r) => r.cells ?? {})) : page.map((r) => r.cells ?? {});
  const shown = fitting<RowView>(page.map((r, i) => ({ id: r.id, title: r.title, cells: cells[i]! })));
  const last = rows[shown.length - 1];
  const more = rows.length > shown.length && last !== undefined;
  const { total } = counted.rows[0]!;
  const notes = [...(listed === null ? [] : [total === 0 ? NONE_MATCH : MATCHING]), ...(more ? [MORE_ROWS] : after !== null ? [LAST_ROWS] : [])];
  return { total, next: more ? encodeCursor({ key: last.sort_key, id: last.id }, of) : null, ...(notes.length === 0 ? {} : { note: notes.join(" ") }), rows: shown };
}

/** At most this many groups in one summary, the largest first. */
export const MAX_GROUPS = 50;
/** The most of a group's value that is shown. */
const MAX_GROUP_VALUE = 200;
/** Past this a summary is given up, so that no call holds the database for long. */
const SUMMARY_TIMEOUT_MS = 5_000;
/** What a group can be made by: values a row has one of, and that read as themselves. */
const GROUPABLE: ReadonlySet<string> = new Set(["text", "url", "number", "date", "checkbox", "select"]);

/** What the rows of a summary, or of one of its groups, come to. Which figures there are depends on the property's type. */
export type Figures = {
  rows: number;
  /** Rows with a value there, and rows without. */
  filled?: number;
  empty?: number;
  sum?: number | string;
  average?: number | string | null;
  lowest?: number | string | null;
  highest?: number | string | null;
  earliest?: string | null;
  latest?: string | null;
  checked?: number;
  unchecked?: number;
  /** The figures above, and a group's own value, as the person's tables write them; those that are numbers only. */
  written?: Record<string, string>;
};
type NamedProperty = { id: string; name: string; type: string; format?: string };
export type Summary = {
  database: { id: string; title: string };
  /** What the figures are of, as a model must not take them for some of the rows. */
  covers: string;
  /** What `written` is for, when there is one. */
  writing?: string;
  property?: NamedProperty;
  note?: string;
  all: Figures;
  groupedBy?: NamedProperty;
  groups?: Array<{ value: string | number | boolean | null } & Figures>;
  /** Groups left out, past MAX_GROUPS. */
  moreGroups?: number;
};

/** The plain number is there for a tool's input: "5.628" can be five thousand or five and a half. */
const WRITING = "Each `written` has the same figures as this person's tables write them. In your answer, copy them from there exactly, every comma, point and space. In a tool's input, use the plain numbers instead.";
/** Of a value the table shows in grey: one a change of type, or of a select's options, couldn't keep. */
const SET_ASIDE = "still show an old one in grey, from before the property's type or options were changed, which isn't counted.";

/** One reading statement, given up after SUMMARY_TIMEOUT_MS. */
async function timed<R extends pg.QueryResultRow>(pool: pg.Pool, sql: string, values: unknown[]): Promise<pg.QueryResult<R>> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query(`SET LOCAL statement_timeout = ${SUMMARY_TIMEOUT_MS}`);
    const found = await client.query<R>(sql, values);
    await client.query("COMMIT");
    return found;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    if ((e as { code?: string }).code === "57014") throw new ToolError("unavailable", "working that out took too long, so there is no answer from here: say so, and don't work it out yourself");
    throw e;
  } finally {
    client.release();
  }
}

/** A property by its id, or by its name in any letter case. */
export function propertyNamed(properties: ReadonlyArray<{ id: string; property: Property }>, asked: unknown, more = ""): { id: string; property: Property } {
  if (typeof asked !== "string") throw new ToolError("invalid", "name the property by its id or its name");
  const byId = properties.find((p) => p.id === asked.trim());
  if (byId !== undefined) return byId;
  const same = (name: string) => name.normalize("NFC").trim().toLowerCase();
  const found = properties.filter((p) => same(p.property.name) === same(asked));
  if (found.length === 0) throw new ToolError("invalid", `this database has no property called that: get_database lists them. A row's title isn't a property${more}`);
  if (found.length > 1) throw new ToolError("invalid", "more than one property of this database has that name: give the id of the one you mean, from get_database");
  return found[0]!;
}

const COMPUTED: ReadonlySet<string> = new Set(["formula", "rollup", "relation"]);
const describe = ({ id, property }: { id: string; property: Property }): NamedProperty => ({ id, name: property.name, type: property.type, ...(property.type === "number" ? { format: property.format } : {}) });
/** Postgres's exact number as JSON's, or as text when it's past what JSON's holds exactly. */
const figure = (n: string | null): number | string | null => (n === null ? null : Math.abs(Number(n)) <= Number.MAX_SAFE_INTEGER ? Number(n) : n);
/** A date as an instant that sorts as text, then as it was written: one with a time zone can be earlier than one that reads earlier. */
const AS_INSTANT = `CASE WHEN $8::boolean AND jsonb_typeof(cell) = 'string' AND pg_input_is_valid(cell #>> '{}', 'timestamptz')
                   THEN to_char(CASE WHEN cell #>> '{}' LIKE '%T%' THEN (cell #>> '{}')::timestamptz AT TIME ZONE 'UTC' ELSE (cell #>> '{}')::timestamp END, 'YYYY-MM-DD HH24:MI:SS.US') || (cell #>> '{}') END`;
const INSTANT_LENGTH = "2026-01-01 00:00:00.000000".length;

/**
 * What a database's rows come to: how many there are, and a property's sum, average, lowest and highest (or a date's
 * first and last, or how many boxes are ticked), over every row the person may read; and the same for each group of
 * rows with one value of another property (decision 0163); of the rows that meet `where`'s conditions, if there are any
 * (0181). A model that is given rows to add up gets it wrong.
 * With a `style`, each number is also written out in it: a model that writes one itself picks a style of its own (0169).
 */
export async function summarizeRows({ pool }: ToolDeps, caller: Caller, input: { databaseId?: unknown; property?: unknown; groupBy?: unknown; where?: unknown }, style: NumberStyle | null = null): Promise<Summary> {
  const database = await databaseOf(pool, caller, input.databaseId, "view");
  const properties = await propertiesOf(pool, database.id);
  const of = input.property === undefined ? null : propertyNamed(properties, input.property);
  const by = input.groupBy === undefined ? null : propertyNamed(properties, input.groupBy);
  if (of !== null && COMPUTED.has(of.property.type)) {
    throw new ToolError("invalid", "formulas, rollups and relations are worked out on people's devices, so this can't be summarized here. Tell the person that you can't read this column, that its values show in the table itself, and don't work it out yourself");
  }
  if (by !== null && !GROUPABLE.has(by.property.type)) throw new ToolError("invalid", "rows can be grouped by a text, link, number, date, checkbox or select property only");
  const only = await matching(pool, caller, properties, input.where, 10);
  type Figured = { grouped: boolean; value: unknown; cut: boolean; groups: number; rows: number; filled: number; kept: number; keptBy: number; sum: string | null; average: string | null; lowest: string | null; highest: string | null; earliest: string | null; latest: string | null; checked: number };
  // Postgres's own numbers are exact, so 0.1 and 0.2 make 0.3. One statement, so the groups add up to the whole.
  const figures = `count(*)::int AS rows, (count(*) FILTER (WHERE filled))::int AS filled, (count(*) FILTER (WHERE kept))::int AS kept, (count(*) FILTER (WHERE kept_by))::int AS "keptBy",
    sum(num)::text AS sum, avg(num)::text AS average, min(num)::text AS lowest, max(num)::text AS highest,
    substr(min(day), ${INSTANT_LENGTH + 1}) AS earliest, substr(max(day), ${INSTANT_LENGTH + 1}) AS latest, (count(*) FILTER (WHERE cell = 'true'::jsonb))::int AS checked`;
  const { rows } = await timed<Figured>(
    pool,
    `WITH ${READABLE(caller)},
     cells AS (
       SELECT v.cells->$4::text AS cell, COALESCE(v.unconverted ? $4::text, false) AS kept, COALESCE(v.unconverted ? $5::text, false) AS kept_by,
              CASE WHEN $6::boolean THEN to_jsonb(COALESCE(v.cells->$5::text = 'true'::jsonb, false)) ELSE NULLIF(NULLIF(v.cells->$5::text, 'null'::jsonb), '""'::jsonb) END AS value
         FROM readable p LEFT JOIN app.row_values v ON v.id = p.id
        WHERE p.parent_id = $3 AND p.kind = 'row' AND ${only?.sql ?? "true"}
     ),
     -- A long text is grouped by its start and a hash of all of it, so sorting many of them stays small; a date by its day.
     read AS MATERIALIZED (
       SELECT CASE WHEN $9::boolean THEN to_jsonb(left(value #>> '{}', 10)) WHEN length(value #>> '{}') > ${MAX_GROUP_VALUE} THEN to_jsonb(left(value #>> '{}', ${MAX_GROUP_VALUE - 1})) ELSE value END AS value,
              CASE WHEN length(value #>> '{}') > ${MAX_GROUP_VALUE} THEN md5(value #>> '{}') END AS whole,
              cell, kept, kept_by, COALESCE(cell NOT IN ('null'::jsonb, '""'::jsonb, '[]'::jsonb), false) AS filled,
              CASE WHEN jsonb_typeof(cell) = 'number' THEN (cell #>> '{}')::numeric END AS num,
              (${AS_INSTANT}) COLLATE "C" AS day
         FROM cells
     )
     SELECT false AS grouped, NULL::jsonb AS value, false AS cut, 0 AS groups, ${figures} FROM read
     UNION ALL
     (SELECT true, value, whole IS NOT NULL, (count(*) OVER ())::int, ${figures} FROM read WHERE $7::boolean GROUP BY value, whole ORDER BY count(*) DESC, value, whole LIMIT ${MAX_GROUPS})`,
    [caller.workspaceId, caller.userId, database.id, of?.id ?? null, by?.id ?? null, by?.property.type === "checkbox", by !== null, of?.property.type === "date", by?.property.type === "date", ...(only?.values ?? [])],
  );
  const type = of?.property.type;
  const formatOf = (p: { property: Property } | null) => (p?.property.type === "number" ? p.property.format : undefined);
  /** `value`: what the group's rows share, when that is a number. */
  const withWritten = (figures: Figures, value?: number): Figures => {
    if (style === null) return figures;
    const out: Record<string, string> = value === undefined ? {} : { value: style.cell(value, formatOf(by)) };
    for (const name of ["rows", "filled", "empty", "checked", "unchecked"] as const) if (figures[name] !== undefined) out[name] = style.cell(figures[name]);
    for (const name of ["sum", "average", "lowest", "highest"] as const) if (figures[name] != null) out[name] = style[name === "average" ? "average" : "cell"](figures[name], formatOf(of));
    return { ...figures, written: out };
  };
  const figuresOf = (f: Figured): Figures => ({
    rows: f.rows,
    ...(type === undefined ? {} : type === "checkbox" ? { checked: f.checked, unchecked: f.rows - f.checked } : { filled: f.filled, empty: f.rows - f.filled }),
    ...(type === "number" ? { sum: figure(f.sum) ?? 0, average: figure(f.average), lowest: figure(f.lowest), highest: figure(f.highest) } : {}),
    ...(type === "date" ? { earliest: f.earliest, latest: f.latest } : {}),
  });
  const valueOf = ({ value, cut }: Figured): string | number | boolean | null => {
    if (value === null || typeof value === "number" || typeof value === "boolean") return value;
    const said = String(value);
    if (by!.property.type === "select") return by!.property.options.find((o) => o.id === said)?.name ?? DELETED_OPTION;
    return cut ? `${said}…` : said;
  };
  const all = rows.find((r) => !r.grouped)!;
  const groups = rows.filter((r) => r.grouped);
  const notes = [
    ...(of?.property.type === "number" && of.property.format === "percent" ? ["These are parts of one: 0.25 is 25%."] : []),
    ...(all.kept > 0 ? [`${all.kept} of the rows without a value ${SET_ASIDE}`] : []),
    ...(by !== null && by.id !== of?.id && all.keptBy > 0 ? [`${all.keptBy} of the rows grouped under no value ${SET_ASIDE}`] : []),
  ];
  return {
    database: { id: database.id, title: database.title },
    covers: only === null ? "Every row of the database that this person may read, whatever filter they have on. Give these figures as they are." : "Every row that matches `where`, of those this person may read, and no others. Give these figures as they are.",
    ...(style === null ? {} : { writing: WRITING }),
    ...(of === null ? {} : { property: describe(of) }),
    ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
    all: withWritten(figuresOf(all)),
    ...(by === null ? {} : { groupedBy: describe(by), groups: groups.map((g) => ({ value: valueOf(g), ...withWritten(figuresOf(g), typeof g.value === "number" ? g.value : undefined) })) }),
    ...(groups.length > 0 && groups[0]!.groups > groups.length ? { moreGroups: groups[0]!.groups - groups.length } : {}),
  };
}

// ---- Writing -------------------------------------------------------------------------------------------------------

export type Written = { pageId: string; changed: ReportItem[] };
type Action = "create_page" | "create_database" | "rename_page" | "move_page" | "trash_page" | "create_row" | "update_row" | "trash_row";

const keyOf = (value: unknown): string => {
  if (typeof value !== "string" || !IDEMPOTENCY_KEY.test(value)) throw new ToolError("invalid", "an idempotency key is 8 to 100 letters, digits, - or _");
  return value;
};
/** An id made from the person, the key and what it names: a retry makes the same one, and nobody else can. */
const derived = (caller: Caller, key: string, what: string) => createHash("sha256").update(`agent\u0000${caller.userId}\u0000${key}\u0000${what}`).digest("base64url").slice(0, 22);

const markdownOf = (value: unknown): string => {
  if (typeof value !== "string") throw new ToolError("invalid", "the text is Markdown, as a string");
  if (value.length > MAX_MARKDOWN) throw new ToolError("invalid", `the text is at most ${MAX_MARKDOWN} characters`);
  return value;
};
const titleOf = (value: unknown): string => {
  if (typeof value !== "string" || !value.isWellFormed() || /[\u0000-\u001f\u007f]/.test(value)) throw new ToolError("invalid", "a title is a line of text");
  const title = value.trim();
  if (title.length > MAX_TITLE) throw new ToolError("invalid", `a title is at most ${MAX_TITLE} characters`);
  return title;
};

/**
 * A place after the last of the parent's children (or the top level's), other than `pageId` itself. A page this key
 * already made keeps its own, so a retry sends the same change and is answered as the first was.
 */
async function endOf(pool: pg.Pool, caller: Caller, parentId: string | null, scope: "workspace" | "private", salt: string, pageId: string, made: boolean): Promise<string> {
  if (made) {
    const own = await pool.query<{ sort_key: string; parent_id: string | null }>("SELECT sort_key, parent_id FROM app.page WHERE id = $1", [pageId]);
    if (own.rows[0] !== undefined && own.rows[0].parent_id === parentId) return own.rows[0].sort_key;
  }
  const { rows } =
    parentId === null
      ? await pool.query<{ key: string | null }>(
          `SELECT max(sort_key COLLATE "C") AS key FROM app.page WHERE workspace_id = $1 AND parent_id IS NULL AND scope = $2 AND (scope = 'workspace' OR owner_id = $3) AND id <> $4`,
          [caller.workspaceId, scope, caller.userId, pageId],
        )
      : await pool.query<{ key: string | null }>(`SELECT max(sort_key COLLATE "C") AS key FROM app.page WHERE parent_id = $1 AND id <> $2`, [parentId, pageId]);
  const last = rows[0]?.key ?? null;
  let next: string;
  try {
    next = keyAfter(last);
  } catch {
    throw new ToolError("invalid", "there's no room after the last page there");
  }
  const suffix = [...createHash("sha256").update(`order\u0000${caller.userId}\u0000${salt}`).digest()].slice(0, 6).map((b, i) => DIGITS[b % (i === 5 ? DIGITS.length - 1 : DIGITS.length)]!).join("");
  return next.length + suffix.length > MAX_KEY_LENGTH - 1 ? next : next + suffix;
}

type Write = { table: Table; id: string; op: "PUT" | "PATCH"; data: Record<string, unknown>; props?: string[] };

/**
 * Applies the writes as the person, through the upload path, all or none; then records the action, once: a retry with
 * the same key is answered as the first was, without a second record. `within` runs in the same transaction.
 */
/** The trash's time is the server's; the value sent only says "trashed", the same on every retry. */
const TRASHED = "1970-01-01T00:00:00.000Z";

/** The ops a caller sends for these writes: a guest writes their own rows of guest_page, as their device does. */
function opsOf(caller: Caller, action: Action, writes: readonly Write[], now: number): Op[] {
  return writes.map((w, i) => {
    const guest = w.table === "page" && caller.role === "guest";
    const base = { op: w.op, table: guest ? ("guest_page" as const) : w.table, id: guest ? `${caller.userId}:${w.id}` : w.id, data: w.data, ...(w.props === undefined ? {} : { props: w.props }) };
    return { ...base, opId: `${action}.${i}`, createdAt: now, hash: hashOp(base) } as Op;
  });
}

/**
 * Whether this key already made this change to this page or row: a retry is answered as the first was, though the page
 * is in the trash now and would read as missing, or has the title it was given. Anything else under the key goes on to be refused, or applied, as usual.
 */
async function done(pool: pg.Pool, caller: Caller, key: string, action: "rename_page" | "trash_page" | "trash_row", id: unknown, data: Record<string, unknown> = { trashed_at: TRASHED }): Promise<boolean> {
  if (typeof id !== "string" || !ID.test(id)) return false;
  const [op] = opsOf(caller, action, [{ table: "page", id, op: "PATCH", data }], 0);
  const { rows } = await pool.query("SELECT 1 FROM app.write_ledger WHERE user_id = $1 AND install_id = $2 AND op_id = $3 AND hash = $4 AND status = 'applied'", [
    caller.userId,
    `agent.${derived(caller, key, "install")}`,
    op!.opId,
    op!.hash,
  ]);
  return rows.length > 0;
}

async function upload(pool: pg.Pool, caller: Caller, key: string, writes: readonly Write[], action: { action: Action; pageId: string; detail?: object }, within?: (db: pg.ClientBase) => Promise<void>): Promise<void> {
  const now = Date.now();
  const ops = opsOf(caller, action.action, writes, now);
  let fresh = false;
  let refused: Result | undefined;
  await applyUpload(
    pool,
    caller.userId,
    { installId: `agent.${derived(caller, key, "install")}`, ops },
    {
      now,
      within: async (db, results) => {
        refused = results.find((r) => r.status !== "applied" && !(r.status === "duplicate" && r.originalStatus === "applied"));
        if (refused !== undefined) throw new Refused();
        fresh = results.every((r) => r.status === "applied");
        if (!fresh) return;
        await within?.(db);
        await db.query("INSERT INTO app.agent_action (workspace_id, user_id, via, key, token_name, action, page_id, detail) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)", [
          caller.workspaceId,
          caller.userId,
          caller.agent.via,
          caller.agent.key,
          caller.agent.name ?? null,
          action.action,
          action.pageId,
          action.detail === undefined ? null : JSON.stringify(action.detail),
        ]);
      },
    },
  ).catch((error: unknown) => {
    if (!(error instanceof Refused)) throw error;
  });
  if (refused === undefined) return;
  const status = refused.originalStatus ?? refused.status;
  if (status === "rejected:not_found" || status === "rejected:forbidden") throw UNCHANGEABLE(action.action.endsWith("row") ? "row" : "page");
  if (status === "rejected:payload_mismatch") throw new ToolError("invalid", "that idempotency key was used for another change");
  throw new ToolError("invalid", refused.reason ?? `the change was refused (${status})`);
}

class Refused extends Error {
  override name = "Refused";
}

/** Whether a page is asked for in Private. Anything but a yes or a no is refused, never taken as a no: that would show the page to the workspace. */
function privateOf(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw new ToolError("invalid", "say whether the page is private with true or false");
  return value;
}

/** A page under one others see is seen by them too, whatever was asked. */
const SEEN_THERE = (what: string) => new ToolError("invalid", `a ${what} under a workspace page isn't private: leave out parentId to make it in Private`);

/** Where a new page or database goes: under a page the person can change, or at the top of the workspace or of their Private pages. */
async function whereTo(pool: pg.Pool, caller: Caller, what: "page" | "database", input: { parentId?: unknown; private?: unknown }): Promise<{ parent: PageRow | null; scope: "workspace" | "private" }> {
  const wantsPrivate = privateOf(input.private);
  if (wantsPrivate && (!caller.privateAllowed || caller.role === "guest")) throw new ToolError("invalid", `a ${what} can't be made in Private here`);
  const parent = input.parentId === undefined || input.parentId === null ? null : await reach(pool, caller, input.parentId, "edit");
  if (parent !== null && parent.kind !== "page") {
    const said = what === "page" ? "pages go under pages; rows go in a database" : "a database goes under a page, or at the top";
    // Where it can go instead, or a model gives up. At the top of the workspace others would see what was to go among the person's own.
    throw new ToolError("invalid", parent.scope === "private" ? `${said}. This one is Private: leave out parentId, with private true` : `${said}: leave out parentId to make it at the top of the workspace`);
  }
  if (wantsPrivate && parent?.scope === "workspace") throw SEEN_THERE(what);
  return { parent, scope: parent?.scope ?? (wantsPrivate ? "private" : "workspace") };
}

/** Refuses what a person moved to where others see it, if the page it was first for has become Private since. */
async function refuseFromPrivate(pool: pg.Pool, caller: Caller, scope: "workspace" | "private", from: unknown, what: "text" | "table"): Promise<void> {
  if (scope !== "workspace" || typeof from !== "string") return;
  // Only their own: whether anyone else's page is Private isn't told.
  const { rowCount } = await pool.query("SELECT 1 FROM app.page WHERE id = $1 AND workspace_id = $2 AND scope = 'private' AND owner_id = $3", [from, caller.workspaceId, caller.userId]);
  if (rowCount !== 0) throw new ToolError("invalid", `the page this ${what} was for is one of your Private pages now, so it isn't put where others see it`);
}

/** Makes a page, under `parentId` or at the top level (in Private, if asked), with Markdown as its text. */
export async function createPage(
  { pool }: ToolDeps,
  caller: Caller,
  input: { parentId?: unknown; title?: unknown; markdown?: unknown; private?: unknown; /** The page this text was first for, where a person moved it from there. */ from?: unknown; idempotencyKey?: unknown },
): Promise<Written> {
  needs(caller, "write");
  const key = keyOf(input.idempotencyKey);
  const title = titleOf(input.title ?? "");
  const markdown = markdownOf(input.markdown ?? "");
  const { parent, scope } = await whereTo(pool, caller, "page", input);
  await refuseFromPrivate(pool, caller, scope, input.from, "text");
  // The text is part of the page's id, so the same key with other text is another change, and refused as one.
  const pageId = `p_${derived(caller, `${key}\u0000${createHash("sha256").update(markdown).digest("hex")}`, "page")}`;
  const read = await readMarkdown(pool, caller, null, null, markdown);
  const doc = { type: "doc", content: read.blocks };
  parseDoc(doc);
  const sortKey = await endOf(pool, caller, parent?.id ?? null, scope, key, pageId, true);
  await upload(
    pool,
    caller,
    key,
    [{ table: "page", id: pageId, op: "PUT", data: { workspace_id: caller.workspaceId, parent_id: parent?.id ?? null, scope, title, sort_key: sortKey, kind: "page" } }],
    { action: "create_page", pageId },
    async (db) => void (await db.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2) ON CONFLICT (page_id) DO NOTHING", [pageId, storedBody(doc)])),
  );
  return { pageId, changed: read.changed };
}

/** A title and a table as asked for, and where it would go. */
type DatabaseInput = { parentId?: unknown; private?: unknown; title?: unknown; csv?: unknown };

const databaseTitleOf = (value: unknown): string => {
  const title = titleOf(value);
  if (title === "") throw new ToolError("invalid", "give the database a title");
  return title;
};
/** A guest may add pages under one shared with them, and never a database. */
const refuseGuest = (caller: Caller) => {
  if (caller.role === "guest") throw new ToolError("invalid", "guests can't make databases");
};

function tableFrom(csv: unknown): ReadTable {
  try {
    return readTable(csv);
  } catch (error) {
    if (error instanceof TableProblem) throw new ToolError("invalid", error.message);
    throw error;
  }
}

/** Everything read from the CSV, as one hash: if a newer server reads the same CSV otherwise, what the card showed isn't made. */
const hashOfTable = (table: ReadTable) => createHash("sha256").update(canonical(table)).digest("hex");

/** Every write that makes the database: its page, its columns, a table view, its rows and their values, in that order. */
function databaseWrites(caller: Caller, databaseId: string, at: { parentId: string | null; scope: "workspace" | "private"; sortKey: string }, title: string, table: ReadTable): Write[] {
  const id = (prefix: string, what: string) => `${prefix}_${derived(caller, databaseId, what)}`;
  let position: string | null = null;
  const next = () => (position = keyAfter(position));
  const properties = table.columns.map((column, i) => propertyOf(id("p", `property ${i}`), column, (option) => id("o", `option ${i} ${option}`)));
  const valueOf = (i: number, value: string | number | boolean | null) => {
    const property = properties[i]!;
    return property.type === "select" ? property.options.find((o) => o.name === value)!.id : value;
  };
  const view: View = { id: id("v", "view"), databaseId, name: "Table", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] };
  const writes: Write[] = [
    { table: "page", id: databaseId, op: "PUT", data: { workspace_id: caller.workspaceId, parent_id: at.parentId, scope: at.scope, title, sort_key: at.sortKey, kind: "database" } },
    ...properties.map((property): Write => ({ table: "database_property", id: property.id, op: "PUT", data: { database_id: databaseId, position: next(), property } })),
    { table: "database_view", id: view.id, op: "PUT", data: { database_id: databaseId, position: keyAfter(null), view } },
  ];
  position = null;
  const rows = table.rows.map((row, r) => ({ id: id("p", `row ${r}`), row, sortKey: next() }));
  writes.push(...rows.map(({ id, row, sortKey }): Write => ({ table: "page", id, op: "PUT", data: { workspace_id: caller.workspaceId, parent_id: databaseId, scope: at.scope, title: row.title, sort_key: sortKey, kind: "row" } })));
  writes.push(
    ...rows.map(({ id, row }): Write => {
      const cells = Object.fromEntries(row.values.flatMap((value, i) => (value === null ? [] : [[properties[i]!.id, valueOf(i, value)]])));
      return { table: "row_values", id, op: "PUT", data: { database_id: databaseId, cells } };
    }),
  );
  return writes;
}

/**
 * Makes a database from a title and a table as CSV (decision 0158): its columns, a view and every row, in one upload,
 * all or none. `hash` is of the table the person was shown (previewDatabase); one read otherwise now is refused.
 *
 * What is asked for is part of the database's id, so the same key with another table is another change, and refused as
 * one. A retry finds the database already made, before the table is read again: a newer server may read it otherwise.
 */
export async function createDatabase({ pool }: ToolDeps, caller: Caller, input: DatabaseInput & { /** The page it was first for, where a person moved it from there. */ from?: unknown; hash?: unknown; idempotencyKey?: unknown }): Promise<{ databaseId: string }> {
  needs(caller, "write");
  refuseGuest(caller);
  const key = keyOf(input.idempotencyKey);
  const title = databaseTitleOf(input.title);
  const asked = createHash("sha256").update(canonical([caller.workspaceId, input.parentId ?? null, privateOf(input.private), title, input.csv ?? null])).digest("hex");
  const databaseId = `p_${derived(caller, `${key}\u0000${asked}`, "database")}`;
  const made = async () => ((await pool.query("SELECT 1 FROM app.page WHERE id = $1 AND workspace_id = $2", [databaseId, caller.workspaceId])).rowCount ?? 0) > 0;
  if (await made()) return { databaseId };
  const { parent, scope } = await whereTo(pool, caller, "database", input);
  await refuseFromPrivate(pool, caller, scope, input.from, "table");
  const table = tableFrom(input.csv);
  if (input.hash !== undefined && input.hash !== hashOfTable(table)) throw new ToolError("changed", "the table is read differently now than when it was shown; ask for it again");
  const sortKey = await endOf(pool, caller, parent?.id ?? null, scope, key, databaseId, false);
  try {
    await upload(pool, caller, key, databaseWrites(caller, databaseId, { parentId: parent?.id ?? null, scope, sortKey }, title, table), {
      action: "create_database",
      pageId: databaseId,
      detail: { rows: table.rows.length, columns: table.columns.length },
    });
  } catch (error) {
    // The same call sent twice at once: the other one made it, at a place this one had not seen taken.
    if (!(error instanceof ToolError) || !(await made())) throw error;
  }
  return { databaseId };
}

/**
 * Puts Markdown in a place on the page (agent/blocks.ts): at the end, after a block, or in place of a run of blocks,
 * named with their hashes as read. Refused, with nothing written, if those blocks changed since.
 */
export async function editPage(deps: ToolDeps, caller: Caller, input: { pageId?: unknown; place?: unknown; markdown?: unknown; idempotencyKey?: unknown }): Promise<Written> {
  needs(caller, "write");
  const key = input.idempotencyKey === undefined ? null : keyOf(input.idempotencyKey);
  const markdown = markdownOf(input.markdown);
  const where = placeOf(input.place);
  const page = await reach(deps.pool, caller, input.pageId, "edit");
  if (page.kind === "database") throw NO_TEXT();
  if (deps.bodies === undefined) throw NO_SERVICE();
  const current = await readBody(deps, caller, page.id);
  const read = await readMarkdown(deps.pool, caller, page.id, current, markdown);
  // No text adds nothing, and in place of blocks takes them away. (The reader gives an empty paragraph for it.)
  let blocks = markdown.trim() === "" ? [] : read.blocks;
  if (key !== null) {
    // With a key, a retry must not write twice (a reply lost after the page service kept the change). The new blocks'
    // ids come from the person, the key and the change, so a retry finds its own first block already on the page.
    const salt = `${key}\u0000${createHash("sha256").update(`${JSON.stringify(where)}\u0000${markdown}`).digest("hex")}`;
    let n = 0;
    const renamed = (node: unknown): unknown => {
      if (typeof node !== "object" || node === null) return node;
      const o = node as { attrs?: Record<string, unknown>; content?: unknown[] };
      const attrs = o.attrs !== undefined && typeof o.attrs["id"] === "string" ? { ...o.attrs, id: `b_${derived(caller, salt, `block ${n++}`).slice(0, 16)}` } : o.attrs;
      return { ...o, ...(attrs === undefined ? {} : { attrs }), ...(Array.isArray(o.content) ? { content: o.content.map(renamed) } : {}) };
    };
    blocks = blocks.map(renamed) as typeof blocks;
    const content = ((current as { content?: Block[] }).content ?? []) as Block[];
    const has = (id: unknown) => content.some((b) => b.attrs?.["id"] === id);
    const first = (blocks[0] as Block | undefined)?.attrs?.["id"];
    // Kept already: its first block is there, or, for a change that only takes blocks away, they are all gone.
    if (first !== undefined ? has(first) : "replace" in where && !has(where.replace.from) && !has(where.replace.to)) return { pageId: page.id, changed: read.changed };
  }
  const edited = await deps.bodies.edit({ pageId: page.id, userId: caller.userId, agent: caller.agent, place: where, blocks: blocks as Block[] });
  switch (edited.outcome) {
    case "edited":
    case "same":
      return { pageId: page.id, changed: read.changed };
    case "changed":
      throw new ToolError("changed", "the page changed since it was read; read it again");
    case "missing":
      throw new ToolError("changed", "a block named isn't on the page any more; read it again");
    case "too-many":
      throw new ToolError("invalid", "that's more blocks than one change may hold");
    default:
      if (edited.reason === "the page service didn't save it") throw new ToolError("unavailable", "the change may or may not have been kept; read the page before trying again");
      throw edited.reason === "the page service didn't answer" ? NO_SERVICE() : UNCHANGEABLE();
  }
}

/** Where a change goes, as a caller sends it. */
export function placeOf(value: unknown): Place {
  const hashes = (h: unknown, n: number | null): string[] => {
    if (!Array.isArray(h) || h.length === 0 || (n !== null && h.length !== n) || !h.every((x) => typeof x === "string" && /^[0-9a-f]{16}$/.test(x))) {
      throw new ToolError("invalid", "name the blocks' hashes, as read");
    }
    return h as string[];
  };
  if (value === "end" || (typeof value === "object" && value !== null && (value as { end?: unknown }).end === true)) return { end: true };
  if (typeof value !== "object" || value === null) throw new ToolError("invalid", "say where: at the end, after a block, or in place of blocks");
  const v = value as { after?: unknown; from?: unknown; to?: unknown; hash?: unknown; hashes?: unknown };
  if (typeof v.after === "string" && ID.test(v.after)) return { after: v.after, hashes: hashes(v.hashes ?? (v.hash === undefined ? undefined : [v.hash]), 1) };
  if (typeof v.from === "string" && ID.test(v.from)) {
    const to = v.to === undefined ? v.from : v.to;
    if (typeof to !== "string" || !ID.test(to)) throw new ToolError("invalid", "name the last block replaced");
    return { replace: { from: v.from, to }, hashes: hashes(v.hashes, null) };
  }
  throw new ToolError("invalid", "say where: at the end, after a block, or in place of blocks");
}

/** A page's or database's new title: a line with something in it. */
const newTitleOf = (value: unknown): string => {
  const title = titleOf(value);
  if (title === "") throw new ToolError("invalid", "say the new title");
  return title;
};

/** The page or database renamed; a row's title is its database's business. */
async function renamable(pool: pg.Pool, caller: Caller, pageId: unknown): Promise<PageRow> {
  const page = await reach(pool, caller, pageId, "edit");
  if (page.kind === "row") throw new ToolError("invalid", "a row's title is changed with update_row");
  return page;
}

/**
 * Changes a page's or database's title. With `was`, the title it had when the change was proposed, it is refused if
 * the page has another by now (decision 0132).
 */
export async function renamePage({ pool }: ToolDeps, caller: Caller, input: { pageId?: unknown; title?: unknown; was?: unknown; idempotencyKey?: unknown }): Promise<{ pageId: string }> {
  needs(caller, "write");
  const key = keyOf(input.idempotencyKey);
  const title = newTitleOf(input.title);
  const page = await renamable(pool, caller, input.pageId);
  if (await done(pool, caller, key, "rename_page", page.id, { title })) return { pageId: page.id };
  if (input.was !== undefined && input.was !== page.title) throw new ToolError("changed", "the page's title changed since it was read; read it again");
  await upload(pool, caller, key, [{ table: "page", id: page.id, op: "PATCH", data: { title } }], { action: "rename_page", pageId: page.id });
  return { pageId: page.id };
}

/** Moves a page under another, or to the top level, at the end. */
export async function movePage({ pool }: ToolDeps, caller: Caller, input: { pageId?: unknown; parentId?: unknown; idempotencyKey?: unknown }): Promise<{ pageId: string }> {
  needs(caller, "write");
  const key = keyOf(input.idempotencyKey);
  const page = await reach(pool, caller, input.pageId, "edit");
  if (page.kind === "row") throw new ToolError("invalid", "a row stays in its database");
  const parent = input.parentId === undefined || input.parentId === null ? null : await reach(pool, caller, input.parentId, "edit");
  if (parent !== null && parent.kind !== "page") throw new ToolError("invalid", "pages go under pages");
  const scope = parent?.scope ?? page.scope;
  const sortKey = await endOf(pool, caller, parent?.id ?? null, scope, `${key}.move`, page.id, false);
  await upload(pool, caller, key, [{ table: "page", id: page.id, op: "PATCH", data: { parent_id: parent?.id ?? null, sort_key: sortKey } }], { action: "move_page", pageId: page.id, detail: { to: parent?.id ?? null } });
  return { pageId: page.id };
}

/** Moves a page, and everything under it, to the trash, from where the person can restore it. */
export async function trashPage({ pool }: ToolDeps, caller: Caller, input: { pageId?: unknown; idempotencyKey?: unknown }): Promise<{ pageId: string }> {
  needs(caller, "trash");
  const key = keyOf(input.idempotencyKey);
  if (await done(pool, caller, key, "trash_page", input.pageId)) return { pageId: input.pageId as string };
  const page = await reach(pool, caller, input.pageId, "edit");
  if (page.kind === "row") throw new ToolError("invalid", "a row is trashed with trash_row");
  await upload(pool, caller, key, [{ table: "page", id: page.id, op: "PATCH", data: { trashed_at: TRASHED } }], { action: "trash_page", pageId: page.id });
  return { pageId: page.id };
}

const cellsOf = (value: unknown): Record<string, unknown> => {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new ToolError("invalid", "cells are an object of property ids and values");
  return value as Record<string, unknown>;
};

/** Adds a row to a database, with a title and stored values; the database checks each value as for the person's own. */
export async function createRow({ pool }: ToolDeps, caller: Caller, input: { databaseId?: unknown; title?: unknown; cells?: unknown; idempotencyKey?: unknown }): Promise<{ rowId: string }> {
  needs(caller, "write");
  const key = keyOf(input.idempotencyKey);
  const title = titleOf(input.title ?? "");
  const cells = cellsOf(input.cells);
  const database = await databaseOf(pool, caller, input.databaseId, "edit");
  const rowId = `p_${derived(caller, key, "row")}`;
  const sortKey = await endOf(pool, caller, database.id, database.scope, key, rowId, true);
  await upload(
    pool,
    caller,
    key,
    [
      { table: "page", id: rowId, op: "PUT", data: { workspace_id: caller.workspaceId, parent_id: database.id, scope: database.scope, title, sort_key: sortKey, kind: "row" } },
      { table: "row_values", id: rowId, op: "PUT", data: { database_id: database.id, cells } },
    ],
    { action: "create_row", pageId: rowId, detail: { database: database.id } },
  );
  return { rowId };
}

/** Changes a row's title, or the cells named, leaving the others as they are. */
export async function updateRow({ pool }: ToolDeps, caller: Caller, input: { rowId?: unknown; title?: unknown; cells?: unknown; idempotencyKey?: unknown }): Promise<{ rowId: string }> {
  needs(caller, "write");
  const key = keyOf(input.idempotencyKey);
  const cells = cellsOf(input.cells);
  const title = input.title === undefined ? undefined : titleOf(input.title);
  if (title === undefined && Object.keys(cells).length === 0) throw new ToolError("invalid", "say what changes: the title or some cells");
  const row = await reach(pool, caller, input.rowId, "edit", "row");
  if (row.kind !== "row") throw UNCHANGEABLE("row");
  const writes: Write[] = [];
  if (title !== undefined) writes.push({ table: "page", id: row.id, op: "PATCH", data: { title } });
  if (Object.keys(cells).length > 0) writes.push({ table: "row_values", id: row.id, op: "PATCH", data: { cells }, props: Object.keys(cells) });
  await upload(pool, caller, key, writes, { action: "update_row", pageId: row.id, detail: { cells: Object.keys(cells).length, title: title !== undefined } });
  return { rowId: row.id };
}

export async function trashRow({ pool }: ToolDeps, caller: Caller, input: { rowId?: unknown; idempotencyKey?: unknown }): Promise<{ rowId: string }> {
  needs(caller, "trash");
  const key = keyOf(input.idempotencyKey);
  if (await done(pool, caller, key, "trash_row", input.rowId)) return { rowId: input.rowId as string };
  const row = await reach(pool, caller, input.rowId, "edit", "row");
  if (row.kind !== "row") throw UNCHANGEABLE("row");
  await upload(pool, caller, key, [{ table: "page", id: row.id, op: "PATCH", data: { trashed_at: TRASHED } }], { action: "trash_row", pageId: row.id });
  return { rowId: row.id };
}

// ---- Proposals -----------------------------------------------------------------------------------------------------
// Chat never writes when the model asks (docs/design/m6-ai-mcp.md, "Chat"): each change is checked as the write would
// check it, and shown to the person, who applies it or not. What is shown is what would go in: the Markdown as it
// will read once written, with what can't be kept listed, and for a change in place, what it takes out.

/** Blocks as a card shows them, for the person to read, naming only the people and pages they may know. */
async function asRead(pool: pg.Pool, caller: Caller, blocks: readonly unknown[]): Promise<string> {
  const doc = { type: "doc", content: blocks.length === 0 ? [{ type: "paragraph" }] : blocks };
  const named = namedIn(doc);
  const names = await namesFor(pool, caller, [...named.users], [...named.pages]);
  return blocks.length === 0 ? "" : readable(parseDoc(doc), { user: (id) => names.users.get(id) ?? null, page: (id) => names.pages.get(id) ?? null });
}

export type EditPreview = {
  page: { id: string; title: string };
  /** What goes in, as it will read. */
  markdown: string;
  /** What it takes out, for a change in place of blocks; null for an addition. */
  removed: string | null; /** Whether the page is one of the person's Private pages. */ private: boolean;
  changed: ReportItem[];
};

/** A change to a page's text, checked as `editPage` checks it, without writing anything. */
export async function previewEdit(deps: ToolDeps, caller: Caller, input: { pageId?: unknown; place?: unknown; markdown?: unknown }): Promise<EditPreview> {
  needs(caller, "write");
  const markdown = markdownOf(input.markdown);
  const where = placeOf(input.place);
  const page = await reach(deps.pool, caller, input.pageId, "edit");
  if (page.kind === "database") throw NO_TEXT();
  const current = await readBody(deps, caller, page.id);
  const read = await readMarkdown(deps.pool, caller, page.id, current, markdown);
  const blocks = markdown.trim() === "" ? [] : (read.blocks as Block[]);
  const content = ((current as { content?: Block[] }).content ?? []) as Block[];
  const placed = placeBlocks(content, where, blocks);
  if ("refused" in placed) {
    if (placed.refused === "too-many") throw new ToolError("invalid", "that's more blocks than one change may hold");
    throw new ToolError("changed", placed.refused === "missing" ? "a block named isn't on the page any more; read it again" : "the page changed since it was read; read it again");
  }
  let removed: string | null = null;
  if ("replace" in where) {
    const first = content.findIndex((b) => b.attrs?.["id"] === where.replace.from);
    const last = content.findIndex((b) => b.attrs?.["id"] === where.replace.to);
    removed = await asRead(deps.pool, caller, content.slice(first, last + 1));
  }
  return { page: { id: page.id, title: page.title }, markdown: await asRead(deps.pool, caller, blocks), removed, private: page.scope === "private", changed: read.changed };
}

export type RenamePreview = { page: { id: string; title: string }; title: string };

/** A new title, checked as `renamePage` checks it, without writing it. `page.title` is the one it has now. */
export async function previewRename({ pool }: ToolDeps, caller: Caller, input: { pageId?: unknown; title?: unknown }): Promise<RenamePreview> {
  needs(caller, "write");
  const title = newTitleOf(input.title);
  const page = await renamable(pool, caller, input.pageId);
  if (page.title === title) throw new ToolError("invalid", "the page already has that title");
  return { page: { id: page.id, title: page.title }, title };
}

export type PagePreview = { parent: { id: string; title: string } | null; private: boolean; title: string; markdown: string; changed: ReportItem[]; /** Chat's model called it Private, though others will see it. */ saidPrivate?: boolean };

/** A new page, checked as `createPage` checks it, without making it. */
export async function previewPage({ pool }: ToolDeps, caller: Caller, input: { parentId?: unknown; title?: unknown; markdown?: unknown; private?: unknown }): Promise<PagePreview> {
  needs(caller, "write");
  const title = titleOf(input.title ?? "");
  const markdown = markdownOf(input.markdown ?? "");
  const { parent, scope } = await whereTo(pool, caller, "page", input);
  const read = await readMarkdown(pool, caller, null, null, markdown);
  return {
    parent: parent === null ? null : { id: parent.id, title: parent.title },
    private: scope === "private",
    title,
    markdown: markdown.trim() === "" ? "" : await asRead(pool, caller, read.blocks),
    changed: read.changed,
  };
}

/** At most this much of a long value is shown on a card. */
const MAX_SHOWN = 300;
/** At most this many of a new database's rows are shown on its card. */
export const SHOWN_ROWS = 5;
export type DatabasePreview = {
  parent: { id: string; title: string } | null;
  private: boolean;
  title: string;
  table: {
    /** The heading of the column that names the rows. */
    titleColumn: string;
    columns: Array<Pick<TableColumn, "name" | "type" | "format">>;
    /** The first few rows, as the table holds them; a select's value is its option's name. */
    rows: Array<{ title: string; values: Array<string | number | boolean | null> }>;
    /** How many rows it makes. */
    count: number;
  };
};

/** A new database, checked as `createDatabase` checks it, without making it; with the hash that Apply sends back. */
export async function previewDatabase({ pool }: ToolDeps, caller: Caller, input: DatabaseInput): Promise<{ preview: DatabasePreview; hash: string }> {
  needs(caller, "write");
  refuseGuest(caller);
  const title = databaseTitleOf(input.title);
  const { parent, scope } = await whereTo(pool, caller, "database", input);
  const table = tableFrom(input.csv);
  const short = <T>(value: T): T | string => (typeof value === "string" && value.length > MAX_SHOWN ? `${value.slice(0, MAX_SHOWN - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : value);
  return {
    preview: {
      parent: parent === null ? null : { id: parent.id, title: parent.title },
      private: scope === "private",
      title,
      table: {
        titleColumn: table.titleColumn,
        columns: table.columns.map(({ name, type, format }) => ({ name, type, ...(format === undefined ? {} : { format }) })),
        rows: table.rows.slice(0, SHOWN_ROWS).map((r) => ({ title: short(r.title), values: r.values.map(short) })),
        count: table.rows.length,
      },
    },
    hash: hashOfTable(table),
  };
}

export type RowPreview = {
  database: { id: string; title: string };
  /** The row changed, or null for a new one. */
  row: { id: string; title: string } | null;
  title: string | null;
  /** The cells written, by their property's name, as stored and as a person reads them. */
  cells: Array<{ propertyId: string; name: string; type: string; value: unknown; shown: string }>;
};

/**
 * A new row, or a change to one, checked as `createRow` and `updateRow` check it, without writing anything. Its cells may
 * name properties, options and people as a person does (decision 0181); what comes back has them as they are stored.
 */
export async function previewRow({ pool }: ToolDeps, caller: Caller, input: { databaseId?: unknown; rowId?: unknown; title?: unknown; cells?: unknown }): Promise<RowPreview> {
  needs(caller, "write");
  const cells = cellsOf(input.cells);
  let database: PageRow;
  let row: PageRow | null = null;
  let title: string | null;
  if (input.rowId !== undefined) {
    title = input.title === undefined ? null : titleOf(input.title);
    if (title === null && Object.keys(cells).length === 0) throw new ToolError("invalid", "say what changes: the title or some cells");
    row = await reach(pool, caller, input.rowId, "edit", "row");
    if (row.kind !== "row" || row.parent_id === null) throw UNCHANGEABLE("row");
    database = await databaseOf(pool, caller, row.parent_id, "edit");
  } else {
    title = titleOf(input.title ?? "");
    database = await databaseOf(pool, caller, input.databaseId, "edit");
  }
  const properties = await propertiesOf(pool, database.id);
  const entries = Object.entries(await storedCells(pool, caller, properties, cells, row === null)).map(([propertyId, value]) => ({ propertyId, property: properties.find((p) => p.id === propertyId)!.property, value }));
  // What a person reads in the cell: options and people by name, not by the ids cells hold.
  const people = entries.filter((e) => e.property.type === "person" && typeof e.value === "string").map((e) => e.value as string);
  const names =
    people.length === 0
      ? new Map<string, string>()
      : new Map((await pool.query<{ user_id: string; name: string }>("SELECT user_id, name FROM app.workspace_member WHERE workspace_id = $1 AND user_id = ANY($2::text[]) AND removed_at IS NULL", [caller.workspaceId, people])).rows.map((r) => [r.user_id, r.name]));
  const optionName = (property: unknown, id: unknown) => ((property as { options?: Array<{ id: string; name: string }> }).options ?? []).find((o) => o.id === id)?.name ?? String(id);
  const shownOf = (property: { type: string }, value: unknown): string => {
    if (value === null || value === undefined) return "";
    if (property.type === "select") return optionName(property, value);
    if (property.type === "multiSelect" && Array.isArray(value)) return value.map((v) => optionName(property, v)).join(", ");
    if (property.type === "person") return names.get(value as string) ?? "Someone";
    if (property.type === "checkbox") return value === true ? "Yes" : "No";
    return typeof value === "string" ? value : JSON.stringify(value);
  };
  const named = entries.map(({ propertyId, property, value }) => ({ propertyId, name: property.name, type: property.type, value, shown: shownOf(property, value) }));
  return { database: { id: database.id, title: database.title }, row: row === null ? null : { id: row.id, title: row.title }, title, cells: named };
}

/** A page the person may reach, at `level`, through this caller: what chat checks of the page someone has open. */
export const reachPage = (pool: pg.Pool, caller: Caller, pageId: unknown, level: "view" | "edit") => reach(pool, caller, pageId, level);
