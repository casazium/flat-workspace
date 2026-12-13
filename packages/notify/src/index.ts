/**
 * Who is told about what (docs/design/m5-comments.md, "Notifications"; M5 PR 2). Pure code with no UI, framework or
 * database imports: apps/server calls it for comments and apps/sync for mentions in a page, each with the facts it has
 * loaded. The messages about what went unread are built in email.ts (PR 3) and slack.ts (PR 5).
 */
export { escapeHtml, MAX_EMAIL_ITEMS, notificationEmail, type EmailContent, type EmailInput } from "./email.ts";
export { escapeSlack, MAX_SLACK_ITEMS, slackMessage, type SlackBlock, type SlackContent, type SlackElement, type SlackInput } from "./slack.ts";
export type { Told } from "./words.ts";

/** What a notification is about, strongest first: a person told twice about one event keeps the first of these. */
export const NOTIFICATION_KINDS = ["mention", "comment_mention", "reply", "new_thread"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export type NotifyEvent =
  /** People newly mentioned in a page's text, by `actor`. */
  | { readonly kind: "mention"; readonly actor: string; readonly mentioned: readonly string[] }
  /**
   * A comment. `thread`: everyone already in its thread, which is whoever started it, replied in it or was mentioned
   * in it. `opens`: it is the thread's first comment, which the page's creator hears of.
   */
  | { readonly kind: "comment"; readonly actor: string; readonly mentioned: readonly string[]; readonly thread: readonly string[]; readonly opens: boolean; readonly pageCreator: string | null }
  /** A comment changed: only people it didn't mention before are told. */
  | { readonly kind: "comment_edit"; readonly actor: string; readonly mentioned: readonly string[]; readonly before: readonly string[] };

export type Recipient = { readonly userId: string; readonly kind: NotificationKind };

/**
 * Who hears of an event, and as what: one notification a person, the strongest kind, never the actor, and only people
 * who can read the page now (`canRead`, which the caller answers from `packages/access`).
 */
export function recipients(event: NotifyEvent, canRead: (userId: string) => boolean): Recipient[] {
  const found = new Map<string, NotificationKind>();
  const add = (userId: string, kind: NotificationKind) => {
    if (userId !== event.actor && !found.has(userId)) found.set(userId, kind);
  };
  switch (event.kind) {
    case "mention":
      for (const id of event.mentioned) add(id, "mention");
      break;
    case "comment":
      for (const id of event.mentioned) add(id, "comment_mention");
      for (const id of event.thread) add(id, "reply");
      if (event.opens && event.pageCreator !== null) add(event.pageCreator, "new_thread");
      break;
    case "comment_edit":
      for (const id of event.mentioned) if (!event.before.includes(id)) add(id, "comment_mention");
      break;
  }
  return [...found].filter(([userId]) => canRead(userId)).map(([userId, kind]) => ({ userId, kind }));
}

/** The longest excerpt kept with a notification, its ellipsis included. */
export const MAX_EXCERPT = 300;

/** Text on one line, cut to MAX_EXCERPT without splitting a character. Postgres can't hold a NUL, which a page can. */
export function excerpt(text: string): string {
  const line = text.replace(/[\s\u0000]+/gu, " ").trim();
  if (line.length <= MAX_EXCERPT) return line;
  let cut = line.slice(0, MAX_EXCERPT - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

/**
 * What a mention inside an excerpt says. `nameOf` gives only the names the recipient may know (a guest isn't told of
 * other guests); a page is never named, since the recipient may not be able to see it.
 */
export function mentionLabel(nameOf: (userId: string) => string | undefined): (kind: string, targetId: string) => string {
  return (kind, targetId) => {
    if (kind === "date") return targetId;
    if (kind === "page") return "a page";
    const name = nameOf(targetId)?.trim();
    return name === undefined || name === "" ? "someone" : name;
  };
}
