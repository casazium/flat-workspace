import type { Elsewhere, Notification } from "../rows/notifications.ts";
import type { Target } from "./target.ts";

/**
 * The inbox (M5 PR 2; docs/design/m5-comments.md, "The inbox"): what others said to the reader, by page, the page heard
 * from last first. Opening one marks it read and goes to its thread or block.
 */
export type InboxProps = {
  notifications: readonly Notification[];
  /** A person's name by user id. */
  nameOf: (userId: string) => string | undefined;
  onOpen: (notification: Notification) => void;
  onMark: (ids: string[], read: boolean) => void;
  /** Where else the reader is told of what goes unread here (M5 PRs 3 and 5). */
  elsewhere: Elsewhere;
  onElsewhere: (what: "email" | "slack", on: boolean) => void;
};

const WHAT: Record<Exclude<Notification["kind"], "ai_limit">, string> = {
  mention: "mentioned you in the page",
  comment_mention: "mentioned you in a comment",
  reply: "replied in a thread you're in",
  new_thread: "commented on a page you made",
};
/** What a notice about the workspace's AI says, by its level. */
export const aiLimitText = (excerpt: string) =>
  excerpt === "100" ? "AI use reached this month's limit: AI stops until next month, or until the limit is raised." : "AI use reached 80% of this month's limit.";
/** The group notices about AI are listed under. */
const AI_GROUP = "AI";

const when = (at: string) => {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

/** Where a notification opens: its thread, else its block, else the page. */
export const placeOf = (n: Pick<Notification, "threadId" | "blockId">): Target | null =>
  n.threadId !== null ? { kind: "thread", id: n.threadId } : n.blockId !== null ? { kind: "block", id: n.blockId } : null;

/** By page, in the order each page's newest comes in a list that is newest first; notices about AI together. */
export function byPage(notifications: readonly Notification[]): Array<{ pageId: string | null; title: string; items: Notification[] }> {
  const groups = new Map<string | null, { pageId: string | null; title: string; items: Notification[] }>();
  for (const n of notifications) {
    const group = groups.get(n.pageId);
    if (group === undefined) groups.set(n.pageId, { pageId: n.pageId, title: n.pageId === null ? AI_GROUP : n.title.trim() === "" ? "Untitled" : n.title, items: [n] });
    else group.items.push(n);
  }
  return [...groups.values()];
}

export function Inbox({ notifications, nameOf, onOpen, onMark, elsewhere, onElsewhere }: InboxProps) {
  const unread = notifications.filter((n) => !n.read).map((n) => n.id);
  return (
    <section className="inbox" aria-label="Inbox">
      <header>
        <h1>Inbox</h1>
        {unread.length === 0 ? null : (
          <button type="button" className="link" onClick={() => onMark(unread, true)}>
            Mark all read
          </button>
        )}
      </header>
      <label className="email">
        <input type="checkbox" checked={elsewhere.email} onChange={(e) => onElsewhere("email", e.target.checked)} /> Email me about what I haven't read after 10 minutes
      </label>
      {elsewhere.slackTeam === null ? null : (
        <label className="email">
          <input type="checkbox" checked={elsewhere.slack} onChange={(e) => onElsewhere("slack", e.target.checked)} />
          <span>
            Message me in Slack about it too, in {elsewhere.slackTeam} <span className="hint">(if your email address is the same there)</span>
          </span>
        </label>
      )}
      {notifications.length === 0 ? <p className="empty">Nothing here yet. You'll see it here when someone mentions you, replies to you, or comments on a page you made.</p> : null}
      {byPage(notifications).map((group) => (
        <section key={group.pageId ?? ""} aria-label={group.title}>
          <h2>{group.title}</h2>
          <ul>
            {group.items.map((n) => {
              const name = n.actorId === null ? undefined : nameOf(n.actorId);
              const who = name === undefined || name.trim() === "" ? "Someone" : name;
              return (
                <li key={n.id} className={n.read ? "notification" : "notification unread"}>
                  <button type="button" className="open" onClick={() => onOpen(n)}>
                    {n.kind === "ai_limit" ? (
                      <span className="what">
                        {n.read ? null : <span className="dot">Unread: </span>}
                        {aiLimitText(n.excerpt)} <time dateTime={n.createdAt}>{when(n.createdAt)}</time>
                      </span>
                    ) : (
                      <>
                        <span className="what">
                          {n.read ? null : <span className="dot">Unread: </span>}
                          <strong>{who}</strong> {WHAT[n.kind]} <time dateTime={n.createdAt}>{when(n.createdAt)}</time>
                        </span>
                        {n.excerpt === "" ? null : <span className="excerpt">{n.excerpt}</span>}
                      </>
                    )}
                  </button>
                  <button type="button" className="link" onClick={() => onMark([n.id], !n.read)}>
                    {n.read ? "Mark unread" : "Mark read"}
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </section>
  );
}
