import { mayReadComments, roleOf, visibleMembers, type AccessView } from "@workspace/access";
import { commentMentions, commentText, parseComment } from "@workspace/editor";
import { excerpt, mentionLabel, recipients, type NotifyEvent } from "@workspace/notify";
import type pg from "pg";
import { Refusal } from "./changes.ts";
import type { Op } from "./parse.ts";

/**
 * Notifications about comments (docs/design/m5-comments.md, "Notifications"; M5 PR 2), written in the transaction that
 * writes the comment, and a person's marks on their own. `packages/notify` decides who is told, `packages/access` who can
 * read the page; migration 0022's triggers delete a notification when its page is lost. Mentions in a page's text are the
 * page service's (apps/sync/src/mentions.ts).
 */

/** How long a notification is kept, read or not. */
export const NOTIFICATION_DAYS = 90;

type Ctx = { db: pg.ClientBase; actor: string; view: AccessView };
/** A comment as it is now; `before` is the body it had, for an edit. */
export type Written = { commentId: string; threadId: string; pageId: string; body: object; before?: object };

/** Everyone in a thread but for one comment: who started it, who replied, and who any of them mentioned. */
async function inThread(db: pg.ClientBase, threadId: string, commentId: string): Promise<{ people: string[]; opens: boolean }> {
  const { rows } = await db.query<{ people: string[]; others: number }>(
    `SELECT (SELECT count(*)::int FROM app.comment WHERE thread_id = $1 AND id <> $2) AS others, ARRAY(
       SELECT created_by FROM app.comment_thread WHERE id = $1 AND created_by IS NOT NULL
       UNION SELECT author_id FROM app.comment WHERE thread_id = $1 AND id <> $2 AND author_id IS NOT NULL
       UNION SELECT m->>'targetId' FROM app.comment c, jsonb_path_query(c.body, '$.content[*].content[*] ? (@.type == "mention").attrs ? (@.kind == "user")') AS m
             WHERE c.thread_id = $1 AND c.id <> $2) AS people`,
    [threadId, commentId],
  );
  return { people: rows[0]!.people, opens: rows[0]!.others === 0 };
}

/**
 * Whether a person hears of comments on the page: they can read it, and its threads reach their device. A guest's
 * device has no threads of a shared database's rows (decision 0065), so they would be sent somewhere empty.
 */
function reads(view: AccessView, pageId: string): (userId: string) => boolean {
  const page = view.page(pageId);
  return (userId) => page !== undefined && mayReadComments(view, userId, pageId) && !(page.kind === "row" && roleOf(view, page.workspaceId, userId) === "guest");
}

export async function notifyOfComment({ db, actor, view }: Ctx, written: Written): Promise<void> {
  const doc = parseComment(written.body);
  const mentioned = commentMentions(doc);
  const page = view.page(written.pageId);
  if (page === undefined) return;
  let event: NotifyEvent;
  if (written.before === undefined) {
    const { people, opens } = await inThread(db, written.threadId, written.commentId);
    event = { kind: "comment", actor, mentioned, thread: people, opens, pageCreator: page.createdBy };
  } else event = { kind: "comment_edit", actor, mentioned, before: commentMentions(parseComment(written.before)) };
  const told = recipients(event, reads(view, written.pageId));
  // What people were already told of follows the comment's text, so an edit leaves no old excerpt behind.
  const earlier = written.before === undefined ? [] : (await db.query<{ user_id: string }>("SELECT user_id FROM app.notification WHERE comment_id = $1", [written.commentId])).rows.map((r) => r.user_id);
  if (told.length === 0 && earlier.length === 0) return;

  const members = view.members(page.workspaceId);
  const names = new Map((await db.query<{ user_id: string; name: string | null }>("SELECT user_id, name FROM app.workspace_member WHERE workspace_id = $1 AND user_id = ANY($2)", [page.workspaceId, mentioned])).rows.map((r) => [r.user_id, r.name ?? undefined]));
  const textFor = (reader: string): string => {
    const seen = new Set(visibleMembers(members, reader).map((m) => m.userId));
    return excerpt(commentText(doc, mentionLabel((id) => (seen.has(id) ? names.get(id) : undefined))));
  };
  if (earlier.length > 0) {
    await db.query("UPDATE app.notification n SET excerpt = t.e FROM unnest($2::text[], $3::text[]) AS t(u, e) WHERE n.comment_id = $1 AND n.user_id = t.u AND n.excerpt <> t.e", [written.commentId, earlier, earlier.map(textFor)]);
  }
  if (told.length === 0) return;
  await db.query(
    `INSERT INTO app.notification (user_id, workspace_id, page_id, kind, thread_id, comment_id, block_id, actor_id, excerpt)
     SELECT t.u, $1, $2, t.k, $3, $4, (SELECT block_id FROM app.comment_thread WHERE id = $3), $5, t.e FROM unnest($6::text[], $7::text[], $8::text[]) AS t(u, k, e)
     -- Mentioned by an edit in a comment they were told of already: that one becomes the mention, unread again.
     ON CONFLICT (user_id, comment_id) DO UPDATE SET kind = EXCLUDED.kind, excerpt = EXCLUDED.excerpt, read_at = NULL, told_at = now()`,
    [page.workspaceId, written.pageId, written.threadId, written.commentId, actor, told.map((r) => r.userId), told.map((r) => r.kind), told.map((r) => textFor(r.userId))],
  );
}

/**
 * A person marks their own notification read, or unread again; nothing else about one can be written. One that is gone, or
 * was never theirs, changes nothing and is no error: it may have been deleted while they were offline.
 */
export async function applyNotificationOp(db: pg.ClientBase, actor: string, op: Op): Promise<void> {
  if (op.op !== "PATCH") throw new Refusal("invalid", "a notification can only be marked read or unread");
  const extra = Object.keys(op.data).find((k) => k !== "read_at");
  if (extra !== undefined) throw new Refusal("invalid", `column ${extra} can't be written`);
  if (!("read_at" in op.data)) return;
  // The server's clock, as for a thread's resolve; marking it read again keeps the first time.
  await db.query(`UPDATE app.notification SET read_at = ${op.data["read_at"] === null ? "NULL" : "COALESCE(read_at, now())"} WHERE id = $1 AND user_id = $2`, [op.id, actor]);
}

/** Where else a person is told of what they haven't read (decisions 0067 and 0069): each a column of their setting, and a record of how far they've been told. */
const ELSEWHERE = { email: "notification_email", slack: "notification_slack" } as const;
export type Elsewhere = keyof typeof ELSEWHERE;

/**
 * A person turns a workspace's email or Slack messages on or off for themself (M5 PRs 3 and 5): the row
 * `<user>:<workspace>`, made by the first choice. Only for a workspace they're in. One turned on again starts from now,
 * with nothing told while it was off.
 */
export async function applySettingOp(db: pg.ClientBase, actor: string, op: Op): Promise<void> {
  if (op.op === "DELETE") throw new Refusal("invalid", "a notification setting can't be deleted");
  if (!op.id.startsWith(`${actor}:`)) throw new Refusal("forbidden", "a person's notification settings are their own");
  const workspaceId = op.id.slice(actor.length + 1);
  const { user_id = actor, workspace_id = workspaceId, email, slack, ...extra } = op.data;
  const [unknown] = Object.keys(extra);
  if (unknown !== undefined) throw new Refusal("invalid", `column ${unknown} can't be written`);
  if (user_id !== actor || workspace_id !== workspaceId) throw new Refusal("invalid", "the setting's id names its person and workspace");
  // Only what was chosen is written: a device that hasn't yet heard of an unsubscribe must not undo it by changing the other.
  const chosen = Object.entries({ email, slack }).filter((c): c is [Elsewhere, unknown] => c[1] !== undefined && c[1] !== null);
  if (chosen.length === 0 && op.op === "PATCH") return;
  if (chosen.length === 0) throw new Refusal("invalid", "a notification setting needs email or slack");
  for (const [what, value] of chosen) if (value !== 0 && value !== 1) throw new Refusal("invalid", `${what} must be 0 or 1`);
  const { rowCount } = await db.query("SELECT 1 FROM app.workspace_member WHERE user_id = $1 AND workspace_id = $2 AND removed_at IS NULL", [actor, workspaceId]);
  if (rowCount === 0) throw new Refusal("forbidden", "not in this workspace");
  for (const [what, value] of chosen) await setElsewhere(db, what, actor, workspaceId, value === 1);
}

/** Writes the choice. The unsubscribe link in an email comes here too. */
export async function setElsewhere(db: pg.ClientBase | pg.Pool, what: Elsewhere, userId: string, workspaceId: string, on: boolean): Promise<void> {
  await db.query(
    `WITH before AS (SELECT 1 FROM app.notification_setting WHERE user_id = $1 AND workspace_id = $2),
     put AS (
       INSERT INTO app.notification_setting (id, user_id, workspace_id, ${what})
       SELECT u.id || ':' || w.id, u.id, w.id, $3 FROM auth."user" u, app.workspace w WHERE u.id = $1 AND w.id = $2
       ON CONFLICT (id) DO UPDATE SET ${what} = EXCLUDED.${what}, updated_at = now() WHERE notification_setting.${what} <> EXCLUDED.${what}
       RETURNING 1
     )
     INSERT INTO app.${ELSEWHERE[what]} (user_id, workspace_id, sent_until) SELECT $1, $2, now() FROM before WHERE $3 AND EXISTS (SELECT 1 FROM put)
     ON CONFLICT (user_id, workspace_id) DO UPDATE SET sent_until = EXCLUDED.sent_until`,
    [userId, workspaceId, on],
  );
}
export const setEmail = (db: pg.ClientBase | pg.Pool, userId: string, workspaceId: string, on: boolean): Promise<void> => setElsewhere(db, "email", userId, workspaceId, on);

/** Deletes notifications older than NOTIFICATION_DAYS, a batch at a time. Returns how many went. */
export async function pruneNotifications(pool: pg.Pool, { batch = 10_000 } = {}): Promise<number> {
  let total = 0;
  for (;;) {
    const { rowCount } = await pool.query("DELETE FROM app.notification WHERE id IN (SELECT id FROM app.notification WHERE created_at < now() - make_interval(days => $1) LIMIT $2)", [NOTIFICATION_DAYS, batch]);
    total += rowCount ?? 0;
    if ((rowCount ?? 0) < batch) return total;
  }
}
