import { DID, headline, line, titleOf, who, workspaceOf, type Told } from "./words.ts";

/**
 * The direct message a person gets in Slack for what they haven't read (docs/design/m5-comments.md, "Slack"; M5 PR 5).
 * It is made of Slack's rich text elements, where every piece of text and every link is a value of its own. Nothing a
 * person wrote is ever read as Slack's markup, so a comment can't mention a channel, hide a link or format the message.
 * Only `text`, which Slack shows in its own notification, is markup, and it is escaped.
 */
export type SlackInput = {
  readonly workspace: string;
  /** Newest first. */
  readonly items: readonly Told[];
  /** How many there are in all, when there are more than `items`. */
  readonly total?: number;
  readonly inboxUrl: string;
};
type Style = { readonly bold?: true };
export type SlackElement = { readonly type: "text"; readonly text: string; readonly style?: Style } | { readonly type: "link"; readonly url: string; readonly text: string };
export type SlackBlock = {
  readonly type: "rich_text";
  readonly elements: ReadonlyArray<{ readonly type: "rich_text_section" | "rich_text_quote"; readonly elements: readonly SlackElement[] }>;
};
export type SlackContent = { readonly text: string; readonly blocks: readonly SlackBlock[] };

/** The most notifications listed in one message; the rest are counted, and wait in the inbox. */
export const MAX_SLACK_ITEMS = 10;

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;" };
/** The three characters Slack's markup gives a meaning of their own, as its documentation asks. */
export const escapeSlack = (text: string): string => text.replace(/[&<>]/g, (c) => ESCAPES[c]!);

const words = (text: string, style?: Style): SlackElement => (style === undefined ? { type: "text", text } : { type: "text", text, style });

export function slackMessage(input: SlackInput): SlackContent {
  const items = input.items.slice(0, MAX_SLACK_ITEMS);
  if (items.length === 0) throw new RangeError("a message needs something to tell");
  const total = Math.max(input.total ?? 0, input.items.length);
  const more = total - items.length;
  const workspace = workspaceOf(input.workspace);
  return {
    text: escapeSlack(headline(items, total, workspace)),
    blocks: [
      ...items.map((item): SlackBlock => {
        const said = line(item.excerpt);
        return {
          type: "rich_text",
          elements: [
            { type: "rich_text_section", elements: [words(who(item), { bold: true }), words(` ${DID[item.kind]} `), { type: "link", url: item.url, text: titleOf(item) }] },
            // Slack refuses an empty piece of text.
            ...(said === "" ? [] : [{ type: "rich_text_quote" as const, elements: [words(said)] }]),
          ],
        };
      }),
      {
        type: "rich_text",
        elements: [
          {
            type: "rich_text_section",
            elements: [
              words(`${more === 0 ? "" : `And ${more.toLocaleString("en-US")} more. `}You haven't read ${total === 1 ? "this" : "these"} in ${workspace} yet. Answer on the page, or stop these messages from `),
              { type: "link", url: input.inboxUrl, text: "your inbox" },
              words("."),
            ],
          },
        ],
      },
    ],
  };
}
