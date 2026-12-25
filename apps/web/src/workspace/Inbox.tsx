import { PLAN_IDS, PLAN_LIMITS } from "@workspace/schema/plans";
import type { Elsewhere, Notification } from "../rows/notifications.ts";
import { dayText } from "./PlanScreen.tsx";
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

const WHAT: Record<Exclude<Notification["kind"], "ai_limit" | "plan">, string> = {
  mention: "mentioned you in the page",
  comment_mention: "mentioned you in a comment",
  reply: "replied in a thread you're in",
  new_thread: "commented on a page you made",
};
/** What a notice about the workspace's AI says, by its level. */
export const aiLimitText = (excerpt: string) =>
  excerpt === "100" ? "AI use reached this month's limit: AI stops until next month, or until the limit is raised." : "AI use reached 80% of this month's limit.";
/** The groups notices about the workspace are listed under, by kind: they have no page. */
const GROUPS: Readonly<Record<string, string>> = { ai_limit: "AI", plan: "Plan" };
/** Plans' names, as notices name them. */
const PLAN_NAMES: Readonly<Record<string, string>> = Object.fromEntries(PLAN_IDS.map((id) => [id, PLAN_LIMITS[id].name]));

/**
 * What a notice about the workspace's plan says (M7 PR 1), from its excerpt: `history:<day>:<days>`, `members:<n>:<cap>`,
 * `fair_use:<n>:<limit>`, `storage:<plan>` or `ai:<plan>`; from M7 PR 2, `past_due:<plan>` and `comp_end:<last free day>:<plan>`.
 * One it can't read still says where to look.
 */
export function planNoticeText(excerpt: string): string {
  const [what, a = "", b = ""] = excerpt.split(":");
  const whole = (text: string) => /^\d+$/.test(text);
  // Every part a notice's words need is there.
  const readable =
    what === "history" ? /^\d{4}-\d{2}-\d{2}$/.test(a) && whole(b) : what === "comp_end" ? /^\d{4}-\d{2}-\d{2}$/.test(a) && PLAN_NAMES[b] !== undefined : what === "members" || what === "fair_use" ? whole(a) && whole(b) : true;
  switch (readable ? what : "") {
    case "history":
      return `Page history older than ${b} days will be deleted on ${dayText(`${a}T00:00:00Z`)}, as the plan now keeps, with removed files that only those versions show. Change the plan before then to keep them.`;
    case "members":
      return `The workspace has ${a} members, more than its plan's ${b}: nobody else can join as a member until there are fewer, or the plan changes.`;
    case "fair_use":
      return `The workspace has ${a} members, more than its plan's fair use of ${b}: a workspace this size moves to Business.`;
    case "storage":
      return "The workspace stores more than its plan allows: uploads and imports are refused until the plan changes, or removed files are deleted, which takes at least 30 days.";
    case "ai":
      return "The workspace's plan has no managed AI, so AI has stopped: set the workspace's own key or AI service, or change the plan.";
    case "past_due":
      return "A payment for the workspace's plan didn't go through. The plan carries on while Stripe tries again; an owner can update the card in Settings, under Billing, Manage billing.";
    case "comp_end":
      return `The free ${PLAN_NAMES[b]} plan ends after ${dayText(`${a}T00:00:00Z`)}, and the workspace moves to Free's limits, with nothing deleted. An owner can buy a plan in Settings, under Billing, to keep it.`;
    default:
      return "Something about the workspace's plan needs a look.";
  }
}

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
    // Notices about the workspace have no page: each kind is a group of its own.
    const key = n.pageId ?? `:${n.kind}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { pageId: n.pageId, title: n.pageId === null ? (GROUPS[n.kind] ?? "Workspace") : n.title.trim() === "" ? "Untitled" : n.title, items: [n] });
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
        <section key={group.pageId ?? `:${group.title}`} aria-label={group.title}>
          <h2>{group.title}</h2>
          <ul>
            {group.items.map((n) => {
              const name = n.actorId === null ? undefined : nameOf(n.actorId);
              const who = name === undefined || name.trim() === "" ? "Someone" : name;
              return (
                <li key={n.id} className={n.read ? "notification" : "notification unread"}>
                  <button type="button" className="open" onClick={() => onOpen(n)}>
                    {n.kind === "ai_limit" || n.kind === "plan" ? (
                      <span className="what">
                        {n.read ? null : <span className="dot">Unread: </span>}
                        {n.kind === "plan" ? planNoticeText(n.excerpt) : aiLimitText(n.excerpt)} <time dateTime={n.createdAt}>{when(n.createdAt)}</time>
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
