import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { escapeSlack, MAX_SLACK_ITEMS, slackMessage, type SlackElement, type SlackInput, type Told } from "./index.ts";

/** The direct message in Slack about what went unread (docs/design/m5-comments.md, "Slack"; M5 PR 5). */
const item = (over: Partial<Told> = {}): Told => ({ kind: "mention", actor: "Ben", pageId: "p1", pageTitle: "Roadmap", excerpt: "Can you check this?", url: "https://app.test/p/p1?w=w1#block=b1", ...over });
const message = (items: Told[], over: Partial<SlackInput> = {}) => slackMessage({ workspace: "Studio", items, inboxUrl: "https://app.test/inbox?w=w1", ...over });
const elements = (m: ReturnType<typeof message>): SlackElement[] => m.blocks.flatMap((b) => b.elements.flatMap((e) => e.elements));
/** What a person reads, a block a line. */
const read = (m: ReturnType<typeof message>) => m.blocks.map((b) => b.elements.map((e) => e.elements.map((x) => x.text).join("")).join(" | "));

describe("positive", () => {
  it("says who did what on which page, quotes it, links to the place, and says why and how to stop", () => {
    expect(message([item()])).toEqual({
      text: "Ben mentioned you on Roadmap",
      blocks: [
        {
          type: "rich_text",
          elements: [
            { type: "rich_text_section", elements: [{ type: "text", text: "Ben", style: { bold: true } }, { type: "text", text: " mentioned you on " }, { type: "link", url: "https://app.test/p/p1?w=w1#block=b1", text: "Roadmap" }] },
            { type: "rich_text_quote", elements: [{ type: "text", text: "Can you check this?" }] },
          ],
        },
        {
          type: "rich_text",
          elements: [
            {
              type: "rich_text_section",
              elements: [{ type: "text", text: "You haven't read this in Studio yet. Answer on the page, or stop these messages from " }, { type: "link", url: "https://app.test/inbox?w=w1", text: "your inbox" }, { type: "text", text: "." }],
            },
          ],
        },
      ],
    });
  });

  it("has words for each kind", () => {
    expect((["mention", "comment_mention", "reply", "new_thread"] as const).map((kind) => message([item({ kind })]).text)).toEqual(["Ben mentioned you on Roadmap", "Ben mentioned you in a comment on Roadmap", "Ben replied on Roadmap", "Ben commented on Roadmap"]);
  });

  it("lists several in one message, newest first as given", () => {
    const m = message([item({ excerpt: "second" }), item({ actor: "Cy", kind: "reply", pageId: "p2", pageTitle: "Budget", excerpt: "first" })]);
    expect(m.text).toBe("2 updates for you in Studio");
    expect(read(m)).toEqual(["Ben mentioned you on Roadmap | second", "Cy replied on Budget | first", "You haven't read these in Studio yet. Answer on the page, or stop these messages from your inbox."]);
  });
});

describe("negative", () => {
  it("refuses to write a message about nothing", () => {
    expect(() => message([])).toThrow(RangeError);
  });

  it("gives nobody's words to Slack as markup: they can't ping a channel, hide a link or format the message", () => {
    const nasty = "<!channel> <https://evil.test|Roadmap> *b* `c` <@U1> &lt;";
    const m = message([item({ actor: nasty, pageTitle: nasty, excerpt: nasty })]);
    // In the blocks it is plain text, whole, in an element of its own; links go only where we say.
    expect(elements(m).filter((e) => e.text === nasty)).toHaveLength(3);
    expect(elements(m).flatMap((e) => (e.type === "link" ? [e.url] : []))).toEqual(["https://app.test/p/p1?w=w1#block=b1", "https://app.test/inbox?w=w1"]);
    // The line Slack shows in its own notification is markup, so it's escaped.
    expect(m.text).not.toMatch(/[<>]/);
    expect(m.text).toContain("&lt;!channel&gt;");
    expect(escapeSlack("a & <b>")).toBe("a &amp; &lt;b&gt;");
  });
});

describe("edge cases", () => {
  it("counts what doesn't fit", () => {
    const many = Array.from({ length: MAX_SLACK_ITEMS }, (_, i) => item({ excerpt: `e${i}` }));
    expect(read(message(many)).at(-1)).toMatch(/^You haven't read these/);
    const over = message([...many, item({ excerpt: "over" })], { total: 1234 });
    expect(over.blocks).toHaveLength(MAX_SLACK_ITEMS + 1);
    expect(read(over).at(-1)).toMatch(/^And 1,224 more\. You haven't read these/);
    expect(JSON.stringify(over)).not.toContain("over\"");
    expect(over.text).toBe("1234 updates for you in Studio");
  });

  it("leaves out an empty quote, which Slack refuses, and names what has no name", () => {
    const m = message([item({ actor: null, pageTitle: " ", excerpt: "\n" })], { workspace: "" });
    expect(read(m)).toEqual(["Someone mentioned you on Untitled", "You haven't read this in your workspace yet. Answer on the page, or stop these messages from your inbox."]);
  });

  it("property: whatever people write, no text is empty, over lines or unescaped, and nothing is lost", () => {
    const words = fc.string({ unit: "binary", maxLength: 400 });
    fc.assert(
      fc.property(fc.array(fc.record({ actor: fc.option(words), pageTitle: words, excerpt: words }), { minLength: 1, maxLength: 12 }), words, (list, workspace) => {
        const m = message(list.map((l) => item(l)), { workspace });
        for (const e of elements(m)) {
          expect(e.text).not.toBe("");
          expect(e.text).not.toMatch(/[\n\r\p{Zl}\p{Zp}]/u);
        }
        expect(m.text).not.toMatch(/[<>\n]/);
        expect(m.blocks.length).toBe(Math.min(list.length, MAX_SLACK_ITEMS) + 1);
      }),
    );
  });
});
