import { authorizeComment, type AccessView, type CommentAction } from "@workspace/access";
import { DocumentError, parseComment } from "@workspace/editor";
import type pg from "pg";
import { Refusal } from "./changes.ts";
import { notifyOfComment } from "./notifications.ts";
import type { CommentTable, Op } from "./parse.ts";

/**
 * Writes to comments (docs/design/m5-comments.md, "Comments: sync and writes"; M5 PR 1). Like a database's tables, the
 * upload writes out page changes before each of these, so a thread on a page made earlier in the same upload finds
 * its page, and each runs in a savepoint apply.ts holds. `packages/access` decides who may do what; Postgres's triggers
 * give each row its page's workspace and section, and guests their copies.
 *
 * A thread is made with its anchor and never moves; it can be resolved and reopened, and deleted by someone who may
 * delete every comment in it. A comment's body is checked against our comment schema; its author can change it.
 * Deleting a thread's last comment deletes the thread.
 */

/** M5's caps: threads on one page, and comments in one thread. */
export const MAX_THREADS_PER_PAGE = 2_000;
export const MAX_COMMENTS_PER_THREAD = 500;
const MAX_ANCHOR = 1_024;
const MAX_QUOTE = 500;
const MAX_BLOCK_ID = 64;

/** `quiet`: nobody is told (an import of an export, decision 0119). */
export type CommentCtx = { db: pg.ClientBase; actor: string; view: AccessView; quiet?: boolean };

const invalid = (message: string) => new Refusal("invalid", message);
const notFound = (what: string) => new Refusal("not_found", `${what} not found`);

/** Columns the server sets, or copies from the page; a device sends them back as it last saw them. */
const SERVER_SET = new Set(["workspace_id", "scope", "owner_id", "owner_removed", "created_at", "created_by", "author_id", "page_id", "edited_at", "resolved_by"]);

function only(data: Record<string, unknown>, allowed: readonly string[], also: readonly string[] = []): void {
  for (const k of Object.keys(data)) if (!allowed.includes(k) && !SERVER_SET.has(k) && !also.includes(k)) throw invalid(`column ${k} can't be written`);
}

function check(view: AccessView, actor: string, action: CommentAction): void {
  const verdict = authorizeComment(view, actor, action);
  if (!verdict.ok) throw new Refusal(verdict.code, verdict.reason);
}

const text = (value: unknown, what: string, max: number, blank = false): string => {
  if (typeof value !== "string" || value.length > max || !value.isWellFormed() || (!blank && value.trim() === "")) {
    throw invalid(`${what} must be ${blank ? "at most" : "1 to"} ${max} characters`);
  }
  return value;
};

/** A body arrives from PowerSync as JSON text; tests may send the object itself. */
function body(value: unknown): object {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      throw invalid("a comment's body must be JSON");
    }
  }
  try {
    return parseComment(parsed).toJSON() as object;
  } catch (error) {
    if (error instanceof DocumentError) throw invalid(error.message);
    throw error;
  }
}

type ThreadRow = { page_id: string; created_by: string | null };
async function threadOf(db: pg.ClientBase, id: unknown): Promise<ThreadRow & { id: string }> {
  if (typeof id !== "string") throw invalid("a comment names its thread");
  const { rows } = await db.query<ThreadRow>("SELECT page_id, created_by FROM app.comment_thread WHERE id = $1", [id]);
  if (rows[0] === undefined) throw notFound(`thread ${id}`);
  return { id, ...rows[0] };
}

async function taken(db: pg.ClientBase, table: CommentTable, id: string): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM app.${table} WHERE id = $1`, [id])).rows.length > 0;
}

/** A thread the writer can't read is one that doesn't exist: checked before anything about it is said. */
function readable(view: AccessView, actor: string, pageId: string, what: string): void {
  const verdict = authorizeComment(view, actor, { kind: "write", pageId });
  if (!verdict.ok && verdict.code === "not_found") throw notFound(what);
}

async function thread(ctx: CommentCtx, op: Op): Promise<void> {
  const { db, actor, view } = ctx;
  if (op.op === "PUT") {
    only(op.data, ["page_id", "block_id", "anchor_start", "anchor_end", "quote", "resolved_at"]);
    const pageId = op.data["page_id"];
    if (typeof pageId !== "string") throw invalid("a thread names its page");
    check(view, actor, { kind: "write", pageId });
    if (op.data["resolved_at"] !== undefined && op.data["resolved_at"] !== null) throw invalid("a new thread is open");
    const blockId = text(op.data["block_id"], "a block id", MAX_BLOCK_ID);
    const start = op.data["anchor_start"] ?? null;
    const end = op.data["anchor_end"] ?? null;
    if ((start === null) !== (end === null)) throw invalid("a thread's range has both ends or neither");
    if (start !== null) {
      text(start, "an anchor", MAX_ANCHOR);
      text(end, "an anchor", MAX_ANCHOR);
    }
    const quote = op.data["quote"] === undefined || op.data["quote"] === null ? "" : text(op.data["quote"], "a quote", MAX_QUOTE, true);
    if (await taken(db, "comment_thread", op.id)) throw invalid(`thread ${op.id} already exists`);
    const count = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.comment_thread WHERE page_id = $1", [pageId]);
    if (count.rows[0]!.n >= MAX_THREADS_PER_PAGE) throw new Refusal("too_large", `a page has at most ${MAX_THREADS_PER_PAGE} threads`);
    const page = view.page(pageId)!;
    await db.query(
      "INSERT INTO app.comment_thread (id, page_id, workspace_id, scope, block_id, anchor_start, anchor_end, quote, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
      [op.id, pageId, page.workspaceId, page.scope, blockId, start, end, quote, actor],
    );
    return;
  }
  const found = await threadOf(db, op.id);
  readable(view, actor, found.page_id, `thread ${op.id}`);
  if (op.op === "PATCH") {
    only(op.data, ["resolved_at"]);
    if (!("resolved_at" in op.data)) return;
    check(view, actor, { kind: "resolve", pageId: found.page_id });
    if (op.data["resolved_at"] === null) await db.query("UPDATE app.comment_thread SET resolved_at = NULL, resolved_by = NULL WHERE id = $1", [op.id]);
    else await db.query("UPDATE app.comment_thread SET resolved_at = COALESCE(resolved_at, now()), resolved_by = COALESCE(resolved_by, $2) WHERE id = $1", [op.id, actor]);
    return;
  }
  // Deleting a thread deletes its comments: allowed to whoever may delete every one of them.
  const authors = await db.query<{ author_id: string | null }>("SELECT DISTINCT author_id FROM app.comment WHERE thread_id = $1", [op.id]);
  for (const a of authors.rows.length === 0 ? [{ author_id: found.created_by }] : authors.rows) {
    check(view, actor, { kind: "delete", pageId: found.page_id, authorId: a.author_id ?? "" });
  }
  await db.query("DELETE FROM app.comment_thread WHERE id = $1", [op.id]);
}

async function comment(ctx: CommentCtx, op: Op): Promise<void> {
  const { db, actor, view } = ctx;
  if (op.op === "PUT") {
    only(op.data, ["thread_id", "body"]);
    const found = await threadOf(db, op.data["thread_id"]);
    readable(view, actor, found.page_id, `thread ${found.id}`);
    check(view, actor, { kind: "write", pageId: found.page_id });
    const doc = body(op.data["body"]);
    if (await taken(db, "comment", op.id)) throw invalid(`comment ${op.id} already exists`);
    const count = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.comment WHERE thread_id = $1", [found.id]);
    if (count.rows[0]!.n >= MAX_COMMENTS_PER_THREAD) throw new Refusal("too_large", `a thread has at most ${MAX_COMMENTS_PER_THREAD} comments`);
    await db.query("INSERT INTO app.comment (id, thread_id, page_id, workspace_id, scope, author_id, body) SELECT $1, t.id, t.page_id, t.workspace_id, t.scope, $3, $4 FROM app.comment_thread t WHERE t.id = $2", [
      op.id,
      found.id,
      actor,
      JSON.stringify(doc),
    ]);
    if (ctx.quiet !== true) await notifyOfComment(ctx, { commentId: op.id, threadId: found.id, pageId: found.page_id, body: doc });
    return;
  }
  const { rows } = await db.query<{ thread_id: string; page_id: string; author_id: string | null; body: object }>("SELECT thread_id, page_id, author_id, body FROM app.comment WHERE id = $1", [op.id]);
  const row = rows[0];
  if (row === undefined) throw notFound(`comment ${op.id}`);
  readable(view, actor, row.page_id, `comment ${op.id}`);
  if (op.op === "PATCH") {
    only(op.data, ["body"]);
    if (!("body" in op.data)) return;
    check(view, actor, { kind: "edit", pageId: row.page_id, authorId: row.author_id ?? "" });
    const doc = body(op.data["body"]);
    await db.query("UPDATE app.comment SET body = $2, edited_at = now() WHERE id = $1", [op.id, JSON.stringify(doc)]);
    if (ctx.quiet !== true) await notifyOfComment(ctx, { commentId: op.id, threadId: row.thread_id, pageId: row.page_id, body: doc, before: row.body });
    return;
  }
  check(view, actor, { kind: "delete", pageId: row.page_id, authorId: row.author_id ?? "" });
  await db.query("DELETE FROM app.comment WHERE id = $1", [op.id]);
  await db.query("DELETE FROM app.comment_thread t WHERE t.id = $1 AND NOT EXISTS (SELECT 1 FROM app.comment c WHERE c.thread_id = t.id)", [row.thread_id]);
}

/** Applies one operation on a comment table, or throws a Refusal. The caller holds a savepoint around it. */
export const applyCommentOp = (ctx: CommentCtx, op: Op & { table: CommentTable }): Promise<void> => (op.table === "comment_thread" ? thread(ctx, op) : comment(ctx, op));

/** The ids an upload's comment operations name, for its scope: pages, and existing threads and comments. */
export function commentNames(op: Op): { pages: string[]; rows: Array<[CommentTable, string]> } {
  if (op.table === "comment_thread" && op.op === "PUT") return { pages: typeof op.data["page_id"] === "string" ? [op.data["page_id"]] : [], rows: [] };
  if (op.table === "comment" && op.op === "PUT") return { pages: [], rows: typeof op.data["thread_id"] === "string" ? [["comment_thread", op.data["thread_id"]]] : [] };
  return { pages: [], rows: [[op.table as CommentTable, op.id]] };
}
