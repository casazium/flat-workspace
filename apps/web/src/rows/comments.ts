import type { GetAll } from "./queries.ts";
import { randomId, type WriteDb, type WriteOptions, type WriteTx } from "./writes.ts";

/**
 * A page's comments on the device (M5 PR 1; docs/design/m5-comments.md). Threads and comments are synced rows, a
 * guest's copies included (they land in the same tables), and are written here first and queued for the server like
 * every other row; `apps/server/src/upload/comments.ts` checks them.
 */
export type Comment = { id: string; threadId: string; authorId: string | null; body: object | null; editedAt: string | null; createdAt: string };
export type Thread = {
  id: string;
  pageId: string;
  blockId: string;
  start: string | null;
  end: string | null;
  quote: string;
  resolvedAt: string | null;
  resolvedBy: string | null;
  createdBy: string | null;
  createdAt: string;
  comments: Comment[];
};
export type NewThread = { blockId: string; start: string | null; end: string | null; quote: string };

export const THREADS_SQL = `SELECT id, page_id AS pageId, block_id AS blockId, anchor_start AS start, anchor_end AS "end", quote, resolved_at AS resolvedAt,
  resolved_by AS resolvedBy, created_by AS createdBy, created_at AS createdAt FROM comment_thread WHERE page_id = ? ORDER BY created_at, id`;
export const COMMENTS_SQL = `SELECT id, thread_id AS threadId, author_id AS authorId, body, edited_at AS editedAt, created_at AS createdAt
  FROM comment WHERE page_id = ? ORDER BY created_at, id`;

const parse = (text: unknown): object | null => {
  if (typeof text !== "string") return null;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
};

/** A page's threads, oldest first, each with its comments oldest first. A thread with no comments isn't shown. */
export function readComments(getAll: GetAll) {
  return {
    threads: async (pageId: string): Promise<Thread[]> => {
      const [threads, comments] = await Promise.all([getAll<Omit<Thread, "comments"> & { quote: string | null }>(THREADS_SQL, [pageId]), getAll<Omit<Comment, "body"> & { body: string }>(COMMENTS_SQL, [pageId])]);
      const by = new Map<string, Comment[]>();
      for (const c of comments) by.set(c.threadId, [...(by.get(c.threadId) ?? []), { ...c, body: parse(c.body) }]);
      return threads.flatMap((t) => {
        const list = by.get(t.id) ?? [];
        return list.length === 0 ? [] : [{ ...t, quote: t.quote ?? "", comments: list }];
      });
    },
  };
}

export type CommentWrites = {
  /**
   * Starts a thread on a page with its first comment, by `author` (the reader). Returns the thread's id. The server
   * sets who wrote it itself; the device's copy names the reader so their comment is theirs before it syncs.
   */
  start: (pageId: string, workspaceId: string, anchor: NewThread, body: object, author: string) => Promise<string>;
  reply: (threadId: string, body: object, author: string) => Promise<string>;
  edit: (commentId: string, body: object) => Promise<void>;
  /** Deletes a comment; deleting a thread's last one deletes the thread. */
  remove: (commentId: string) => Promise<void>;
  resolve: (threadId: string, resolved: boolean) => Promise<void>;
};

export function commentWrites(db: WriteDb, { now = Date.now, newId = randomId }: WriteOptions = {}): CommentWrites {
  const stamp = () => JSON.stringify({ opId: newId("o"), createdAt: now() });
  const at = () => new Date(now()).toISOString();
  const threadOf = async (tx: WriteTx, id: string) => {
    const [t] = await tx.getAll<{ pageId: string; workspaceId: string }>("SELECT page_id AS pageId, workspace_id AS workspaceId FROM comment_thread WHERE id = ?", [id]);
    if (t === undefined) throw new Error("This thread isn't on this device.");
    return t;
  };
  const insertComment = async (tx: WriteTx, threadId: string, pageId: string, workspaceId: string, body: object, author: string) => {
    const id = newId("c");
    await tx.execute("INSERT INTO comment (id, thread_id, page_id, workspace_id, author_id, body, created_at, _metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [
      id,
      threadId,
      pageId,
      workspaceId,
      author,
      JSON.stringify(body),
      at(),
      stamp(),
    ]);
    return id;
  };
  return {
    start: (pageId, workspaceId, anchor, body, author) =>
      db.writeTransaction(async (tx) => {
        const id = newId("t");
        await tx.execute("INSERT INTO comment_thread (id, page_id, workspace_id, block_id, anchor_start, anchor_end, quote, created_by, created_at, _metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
          id,
          pageId,
          workspaceId,
          anchor.blockId,
          anchor.start,
          anchor.end,
          anchor.quote,
          author,
          at(),
          stamp(),
        ]);
        await insertComment(tx, id, pageId, workspaceId, body, author);
        return id;
      }),
    reply: (threadId, body, author) =>
      db.writeTransaction(async (tx) => {
        const t = await threadOf(tx, threadId);
        return insertComment(tx, threadId, t.pageId, t.workspaceId, body, author);
      }),
    edit: (commentId, body) =>
      db.writeTransaction(async (tx) => {
        const [found] = await tx.getAll<{ id: string }>("SELECT id FROM comment WHERE id = ?", [commentId]);
        if (found === undefined) throw new Error("This comment isn't on this device.");
        await tx.execute("UPDATE comment SET body = ?, edited_at = ?, _metadata = ? WHERE id = ?", [JSON.stringify(body), at(), stamp(), commentId]);
      }),
    remove: (commentId) =>
      db.writeTransaction(async (tx) => {
        const [found] = await tx.getAll<{ threadId: string; others: number }>(
          "SELECT thread_id AS threadId, (SELECT count(*) FROM comment o WHERE o.thread_id = c.thread_id AND o.id <> c.id) AS others FROM comment c WHERE id = ?",
          [commentId],
        );
        if (found === undefined) return;
        // The server deletes a thread with its last comment; so does the device, by deleting the thread itself. The
        // comment goes from the device when the server's deletion syncs; a thread that's gone isn't shown meanwhile.
        if (Number(found.others) === 0) await tx.execute("UPDATE comment_thread SET _deleted = TRUE, _metadata = ? WHERE id = ?", [stamp(), found.threadId]);
        else await tx.execute("UPDATE comment SET _deleted = TRUE, _metadata = ? WHERE id = ?", [stamp(), commentId]);
      }),
    resolve: (threadId, resolved) =>
      db.writeTransaction(async (tx) => {
        await threadOf(tx, threadId);
        await tx.execute("UPDATE comment_thread SET resolved_at = ?, _metadata = ? WHERE id = ?", [resolved ? at() : null, stamp(), threadId]);
      }),
  };
}
