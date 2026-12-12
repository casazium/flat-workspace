import type { NotificationKind } from "./index.ts";

/**
 * Words an email and a Slack message share (M5 PRs 3 and 5). Every value from a person (names, titles, excerpts) is put
 * on one line, so nothing in a comment or a title can become a header or a line of its own.
 */

/** One notification, as a message about it needs it. */
export type Told = {
  readonly kind: NotificationKind;
  /** Who did it, or null where the reader isn't told (another guest, a deleted account). */
  readonly actor: string | null;
  readonly pageId: string;
  readonly pageTitle: string;
  readonly excerpt: string;
  /** Where it opens in the app. */
  readonly url: string;
};

/** The longest a name or title gets in a message. */
const MAX_NAME = 80;

/** What someone did, before the page's title. */
export const DID: Record<NotificationKind, string> = { mention: "mentioned you on", comment_mention: "mentioned you in a comment on", reply: "replied on", new_thread: "commented on" };

/** On one line, with no control characters, cut to `max` without splitting a character. */
export function line(text: string, max = Infinity): string {
  const flat = text.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}
const named = (text: string | null, otherwise: string) => {
  const name = line(text ?? "", MAX_NAME);
  return name === "" ? otherwise : name;
};
export const who = (item: Told) => named(item.actor, "Someone");
export const titleOf = (item: Told) => named(item.pageTitle, "Untitled");
export const workspaceOf = (name: string) => named(name, "your workspace");

export function byPage(items: readonly Told[]): Told[][] {
  const pages = new Map<string, Told[]>();
  for (const item of items) {
    const page = pages.get(item.pageId);
    if (page === undefined) pages.set(item.pageId, [item]);
    else page.push(item);
  }
  return [...pages.values()];
}

/** The whole message in a line: an email's subject, and what Slack shows in its own notification. `items` isn't empty. */
export function headline(items: readonly Told[], total: number, workspace: string): string {
  const first = items[0]!;
  if (total === 1) return `${who(first)} ${DID[first.kind]} ${titleOf(first)}`;
  return byPage(items).length === 1 && total === items.length ? `${total} updates for you on ${titleOf(first)}` : `${total} updates for you in ${workspace}`;
}
