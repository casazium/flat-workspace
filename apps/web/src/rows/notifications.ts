import type { GetAll } from "./queries.ts";
import { randomId, type WriteDb, type WriteOptions } from "./writes.ts";

/**
 * The reader's notifications on the device (M5 PR 2; docs/design/m5-comments.md, "The inbox"). The server makes and
 * deletes them, and only their person's are synced; the device marks them read, which queues for the server like any
 * other change, so a notification read here is read on the person's other devices.
 */
export type NotificationKind = "mention" | "comment_mention" | "reply" | "new_thread" | "ai_limit" | "plan";
export type Notification = {
  id: string;
  kind: NotificationKind;
  /** The page it's about; null for a notice about the workspace's AI (M6 PR 2c), whose excerpt is "80" or "100". */
  pageId: string | null;
  /** The page's title, as the device has it. */
  title: string;
  threadId: string | null;
  blockId: string | null;
  actorId: string | null;
  excerpt: string;
  createdAt: string;
  read: boolean;
};
const KINDS: readonly string[] = ["mention", "comment_mention", "reply", "new_thread", "ai_limit", "plan"];

/**
 * A workspace's notifications, newest first. One whose page is in the trash, or hasn't reached the device, has nowhere
 * to open and isn't listed or counted; it is back when the page is. A guest's pages are their own `guest_page` rows, and
 * rows of their databases are in `page`. A notice about the workspace's AI has no page, and opens the AI screen.
 */
export const NOTIFICATIONS_SQL = `SELECT n.id AS id, n.kind AS kind, n.page_id AS pageId, COALESCE(p.title, g.title, '') AS title, n.thread_id AS threadId, n.block_id AS blockId,
    n.actor_id AS actorId, n.excerpt AS excerpt, n.created_at AS createdAt, n.read_at IS NOT NULL AS read
  FROM notification n LEFT JOIN page p ON p.id = n.page_id LEFT JOIN guest_page g ON g.page_id = n.page_id
  WHERE n.workspace_id = ?1 AND (n.kind IN ('ai_limit', 'plan') OR (p.id IS NOT NULL AND p.trashed_at IS NULL) OR (p.id IS NULL AND g.id IS NOT NULL AND g.trashed_at IS NULL))
  ORDER BY n.created_at DESC, n.id`;

export function readNotifications(getAll: GetAll) {
  return {
    notifications: async (workspaceId: string): Promise<Notification[]> =>
      (await getAll<Omit<Notification, "read"> & { read: number | boolean }>(NOTIFICATIONS_SQL, [workspaceId]))
        .filter((n) => KINDS.includes(n.kind))
        .map((n) => ({ ...n, excerpt: n.excerpt ?? "", read: n.read === 1 || n.read === true })),
    /** Where else the reader is told of what they haven't read: both, until they say no; Slack only where it's connected. */
    elsewhere: async (workspaceId: string): Promise<Elsewhere> => {
      const [setting] = await getAll<{ email: number | null; slack: number | null }>("SELECT email, slack FROM notification_setting WHERE workspace_id = ?", [workspaceId]);
      const [workspace] = await getAll<{ team: string | null }>("SELECT slack_team AS team FROM workspace WHERE id = ?", [workspaceId]);
      const on = (value: number | null | undefined) => Number(value ?? 1) !== 0;
      return { email: on(setting?.email), slack: on(setting?.slack), slackTeam: workspace?.team ?? null };
    },
  };
}

/** `slackTeam`: the Slack team the workspace is connected to, or null where there's none to be told in. */
export type Elsewhere = { email: boolean; slack: boolean; slackTeam: string | null };
export const ELSEWHERE_DEFAULT: Elsewhere = { email: true, slack: true, slackTeam: null };

export type NotificationWrites = {
  /** Marks notifications read, or unread again; those already so, or no longer here, are left alone. */
  mark: (ids: readonly string[], read: boolean) => Promise<void>;
  /** Turns the reader's email or Slack messages for a workspace on or off. */
  setElsewhere: (userId: string, workspaceId: string, what: "email" | "slack", on: boolean) => Promise<void>;
};

/** Each transaction uploads as one request, which takes at most 1,000 changes. */
export const MARK_BATCH = 500;

export function notificationWrites(db: WriteDb, { now = Date.now, newId = randomId }: WriteOptions = {}): NotificationWrites {
  return {
    mark: async (ids, read) => {
      for (let i = 0; i < ids.length; i += MARK_BATCH) {
        await db.writeTransaction(async (tx) => {
          for (const id of ids.slice(i, i + MARK_BATCH)) {
            const [found] = await tx.getAll<{ read: number }>("SELECT read_at IS NOT NULL AS read FROM notification WHERE id = ?", [id]);
            if (found === undefined || (Number(found.read) === 1) === read) continue;
            await tx.execute("UPDATE notification SET read_at = ?, _metadata = ? WHERE id = ?", [read ? new Date(now()).toISOString() : null, JSON.stringify({ opId: newId("o"), createdAt: now() }), id]);
          }
        });
      }
    },
    setElsewhere: (userId, workspaceId, what, on) =>
      db.writeTransaction(async (tx) => {
        const id = `${userId}:${workspaceId}`;
        const meta = JSON.stringify({ opId: newId("o"), createdAt: now() });
        const [found] = await tx.getAll<{ id: string }>("SELECT id FROM notification_setting WHERE id = ?", [id]);
        // Only the one chosen is written: the other may have been changed elsewhere, by an email's unsubscribe link.
        if (found === undefined) await tx.execute(`INSERT INTO notification_setting (id, workspace_id, ${what}, _metadata) VALUES (?, ?, ?, ?)`, [id, workspaceId, on ? 1 : 0, meta]);
        else await tx.execute(`UPDATE notification_setting SET ${what} = ?, _metadata = ? WHERE id = ?`, [on ? 1 : 0, meta, id]);
      }),
  };
}
