import type { NotificationKind } from "./index.ts";

/**
 * The email a person gets for what they haven't read (docs/design/m5-comments.md, "Email"; M5 PR 3): one message for a
 * workspace, grouped by page, in text and HTML. Every value from a person (names, titles, excerpts) is put on one line
 * and escaped, so nothing in a comment or a title can become markup, a header or a line of its own.
 */
export type EmailItem = {
  readonly kind: NotificationKind;
  /** Who did it, or null where the reader isn't told (another guest, a deleted account). */
  readonly actor: string | null;
  readonly pageId: string;
  readonly pageTitle: string;
  readonly excerpt: string;
  /** Where it opens in the app. */
  readonly url: string;
};
export type EmailInput = {
  readonly workspace: string;
  /** Newest first. */
  readonly items: readonly EmailItem[];
  /** How many there are in all, when there are more than `items`. */
  readonly total?: number;
  readonly inboxUrl: string;
  readonly unsubscribeUrl: string;
};
export type EmailContent = { readonly subject: string; readonly text: string; readonly html: string };

/** The most notifications listed in one email; the rest are counted, and wait in the inbox. */
export const MAX_EMAIL_ITEMS = 20;
/** The longest a name or title gets in an email. */
const MAX_NAME = 80;

const WHAT: Record<NotificationKind, string> = {
  mention: "mentioned you on the page",
  comment_mention: "mentioned you in a comment",
  reply: "replied in a thread you're in",
  new_thread: "commented on a page you made",
};
const SUBJECT: Record<NotificationKind, string> = { mention: "mentioned you on", comment_mention: "mentioned you in a comment on", reply: "replied on", new_thread: "commented on" };

/** On one line, with no control characters, cut to `max` without splitting a character. */
function line(text: string, max = Infinity): string {
  const flat = text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}
const named = (text: string | null, otherwise: string) => {
  const name = line(text ?? "", MAX_NAME);
  return name === "" ? otherwise : name;
};
const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (c) => ESCAPES[c]!);

const who = (item: EmailItem) => named(item.actor, "Someone");
const titleOf = (item: EmailItem) => named(item.pageTitle, "Untitled");

function byPage(items: readonly EmailItem[]): EmailItem[][] {
  const pages = new Map<string, EmailItem[]>();
  for (const item of items) {
    const page = pages.get(item.pageId);
    if (page === undefined) pages.set(item.pageId, [item]);
    else page.push(item);
  }
  return [...pages.values()];
}

export function notificationEmail(input: EmailInput): EmailContent {
  const items = input.items.slice(0, MAX_EMAIL_ITEMS);
  const first = items[0];
  if (first === undefined) throw new RangeError("an email needs something to tell");
  const total = Math.max(input.total ?? 0, input.items.length);
  const more = total - items.length;
  const pages = byPage(items);
  const workspace = named(input.workspace, "your workspace");
  const subject =
    total === 1 ? `${who(first)} ${SUBJECT[first.kind]} ${titleOf(first)}` : pages.length === 1 && more === 0 ? `${total} updates for you on ${titleOf(first)}` : `${total} updates for you in ${workspace}`;
  const rest = more === 0 ? null : `And ${more.toLocaleString("en-US")} more in your inbox.`;
  const why = `You're getting this because you haven't read ${total === 1 ? "it" : "them"} in ${workspace} yet. Replies to this email aren't read: answer on the page.`;

  const text = [
    ...pages.map((page) => [titleOf(page[0]!), ...page.map((item) => [`${who(item)} ${WHAT[item.kind]}:`, ...(line(item.excerpt) === "" ? [] : [`  ${line(item.excerpt)}`]), `  ${item.url}`].join("\n"))].join("\n\n")),
    ...(rest === null ? [] : [rest]),
    `Your inbox: ${input.inboxUrl}`,
    `--\n${why}\nStop these emails: ${input.unsubscribeUrl}`,
  ].join("\n\n");

  const e = escapeHtml;
  const link = (url: string, label: string) => `<a href="${e(url)}" style="color:#1f6f5c">${e(label)}</a>`;
  const html = [
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${e(subject)}</title></head>`,
    `<body style="margin:0;padding:24px;font:16px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif;color:#1c2326;background:#ffffff"><div style="max-width:560px;margin:0 auto">`,
    ...pages.map((page) =>
      [
        `<h2 style="font-size:18px;margin:24px 0 8px">${e(titleOf(page[0]!))}</h2>`,
        ...page.map(
          (item) =>
            `<div style="margin:0 0 16px;padding-left:12px;border-left:3px solid #1f6f5c"><div><strong>${e(who(item))}</strong> ${e(WHAT[item.kind])}</div>${line(item.excerpt) === "" ? "" : `<div>${e(line(item.excerpt))}</div>`}<div>${link(item.url, "Open")}</div></div>`,
        ),
      ].join(""),
    ),
    ...(rest === null ? [] : [`<p>${e(rest)}</p>`]),
    `<p>${link(input.inboxUrl, "Open your inbox")}</p>`,
    `<p style="margin-top:32px;font-size:13px;color:#5c676c">${e(why)} ${link(input.unsubscribeUrl, "Stop these emails")}</p>`,
    `</div></body></html>`,
  ].join("");
  return { subject, text: `${text}\n`, html };
}
