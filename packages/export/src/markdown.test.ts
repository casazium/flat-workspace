import { schema } from "@workspace/editor";
import type { Node as PMNode } from "prosemirror-model";
import { describe, expect, it } from "vitest";
import { ALERTS, destination, escapeText, LOSSES, readable, writeMarkdown, type Names } from "./markdown.ts";

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; marks?: { type: string; attrs?: Record<string, unknown> }[]; text?: string };

const names: Names = { user: (id) => (id === "u_1" ? "Ada Lovelace" : null), page: (id) => (id === "p_1" ? "Plans" : null) };
const t = (text: string, ...marks: string[]): Json => ({ type: "text", text, ...(marks.length > 0 ? { marks: marks.map((type) => ({ type })) } : {}) });
const link = (text: string, href: string, ...marks: string[]): Json => ({ type: "text", text, marks: [...marks.map((type) => ({ type })), { type: "link", attrs: { href } }] });
const p = (...content: Json[]): Json => ({ type: "paragraph", ...(content.length > 0 ? { content } : {}) });
const doc = (...content: Json[]): PMNode => schema.nodeFromJSON({ type: "doc", content });
const md = (...content: Json[]) => writeMarkdown(doc(...content), names).markdown;
const item = (...content: Json[]): Json => ({ type: "listItem", content });
const cell = (header: boolean, ...content: Json[]): Json => ({ type: "tableCell", attrs: { header }, content });

describe("positive", () => {
  it("writes text blocks: paragraphs, headings, quotes, dividers", () => {
    expect(md(p(t("Hello")), { type: "heading", attrs: { level: 2 }, content: [t("Plans")] }, { type: "quote", content: [p(t("a")), p(t("b"))] }, { type: "divider" })).toBe(
      "Hello\n\n## Plans\n\n> a\n>\n> b\n\n---",
    );
  });

  it("writes marks as Markdown beside letters, and underline as HTML", () => {
    expect(md(p(t("a"), t("b", "bold"), t(" "), t("c", "italic"), t(" "), t("d", "bold", "italic"), t(" "), t("e", "strike"), t("f", "underline"), t("g", "inlineCode")))).toBe(
      "a**b** *c* ***d*** ~~e~~<u>f</u>`g`",
    );
    // Right after another delimiter, Markdown's would run together: HTML instead.
    expect(md(p(t("b", "bold"), t("c", "italic"), t("d", "strike")))).toBe("**b**<em>c</em>~~d~~");
    expect(md(p(t("b", "bold"), t("d", "strike")))).toBe("**b**<s>d</s>");
  });

  it("writes lists, numbered lists from their start, and tasks", () => {
    const written = md(
      { type: "bulletList", content: [item(p(t("one"))), item(p(t("two")), { type: "bulletList", content: [item(p(t("deep")))] })] },
      { type: "orderedList", attrs: { start: 3 }, content: [item(p(t("three"))), item(p(t("four")))] },
      { type: "todo", attrs: { checked: true }, content: [p(t("done"))] },
      { type: "todo", attrs: { checked: false }, content: [p(t("open")), p(t("more"))] },
    );
    expect(written).toBe("- one\n\n- two\n\n  - deep\n\n3. three\n\n4. four\n\n- [x] done\n\n- [ ] open\n\n  more");
  });

  it("writes code with a fence longer than any inside, and its language", () => {
    expect(md({ type: "code", attrs: { language: "ts" }, content: [t("let a = 1;\n```\nb")] })).toBe("````ts\nlet a = 1;\n```\nb\n````");
    expect(md({ type: "code", attrs: { language: null } })).toBe("```\n```");
  });

  it("writes the agent dialect: mentions, page links, cards, attachments, toggles and callouts", () => {
    const written = md(
      p({ type: "mention", attrs: { kind: "user", targetId: "u_1" } }, t(" on "), { type: "mention", attrs: { kind: "page", targetId: "p_1" } }, t(" by "), { type: "mention", attrs: { kind: "date", targetId: "2026-12-14" } }),
      { type: "pageLink", attrs: { pageId: "p_1" } },
      { type: "linkCard", attrs: { url: "https://example.com/a", title: "Example" } },
      { type: "linkCard", attrs: { url: "https://example.com/b", title: null } },
      { type: "file", attrs: { attachmentId: "a_1", name: "report.pdf", size: 10 } },
      { type: "image", attrs: { attachmentId: "a_2", alt: "chart" } },
      { type: "image", attrs: { url: "https://example.com/c.png", alt: "" } },
      { type: "toggle", content: [p(t("Details")), p(t("inside"))] },
      { type: "callout", attrs: { icon: "⚠️" }, content: [p(t("Careful"))] },
      { type: "callout", attrs: { icon: "🔥" }, content: [p(t("Hot"))] },
      { type: "callout", attrs: { icon: null }, content: [p(t("Plain"))] },
    );
    expect(written.split("\n\n")).toEqual([
      "[\\@Ada Lovelace](fw-mention:user/u_1) on [Plans](fw-mention:page/p_1) by [2026-12-14](fw-mention:date/2026-12-14)",
      "[Plans](fw-page:p_1)",
      "[Example](fw-card:https://example.com/a)",
      "[https\\://example.com/b](fw-card:https://example.com/b)",
      "[report.pdf](fw-file:a_1)",
      "![chart](fw-file:a_2)",
      "![](https://example.com/c.png)",
      "> [!TOGGLE]\n> Details\n>\n> inside",
      "> [!WARNING]\n> Careful",
      "> [!CALLOUT 🔥]\n> Hot",
      "> [!CALLOUT]\n> Plain",
    ]);
  });

  it("writes tables with GitHub's syntax, aligned by the first row", () => {
    const table = {
      type: "table",
      content: [
        { type: "tableRow", content: [{ ...cell(true, p(t("Name"))), attrs: { header: true, align: "left" } }, { ...cell(true, p(t("Count"))), attrs: { header: true, align: "right" } }] },
        { type: "tableRow", content: [{ ...cell(false, p(t("a|b"))), attrs: { header: false, align: "left" } }, { ...cell(false, p(t("1"), { type: "hardBreak" }, t("2"))), attrs: { header: false, align: "right" } }] },
      ],
    };
    const written = writeMarkdown(doc(table), names);
    expect(written.markdown).toBe("| Name | Count |\n| :--- | ---: |\n| a\\|b | 1<br>2 |");
    expect(written.lost).toEqual([]);
  });

  it("gives each top-level block with its id, written as in the whole", () => {
    const node = schema.nodeFromJSON({ type: "doc", content: [{ ...p(t("a")), attrs: { id: "b_1" } }, { type: "paragraph", attrs: { id: "b_2" } }, { type: "divider", attrs: { id: "b_3" } }] });
    const written = writeMarkdown(node, names);
    expect(written.blocks).toEqual([
      { id: "b_1", type: "paragraph", markdown: "a" },
      { id: "b_2", type: "paragraph", markdown: "" },
      { id: "b_3", type: "divider", markdown: "---" },
    ]);
    expect(written.markdown).toBe("a\n\n---");
  });

  it("uses GitHub's alert for each of its icons", () => {
    for (const [kind, icon] of Object.entries(ALERTS)) expect(md({ type: "callout", attrs: { icon }, content: [p(t("x"))] })).toBe(`> [!${kind}]\n> x`);
  });
});

describe("negative", () => {
  it("throws on a node that isn't a block", () => {
    const text = schema.text("loose");
    expect(() => writeMarkdown(schema.nodeFromJSON({ type: "doc", content: [p(t("a"))] }).copy(schema.nodes["paragraph"]!.create(null, text).content), names)).toThrow(/can't write a text block/);
  });

  it("names what it can't see without showing it", () => {
    expect(md(p({ type: "mention", attrs: { kind: "user", targetId: "u_gone" } }, { type: "mention", attrs: { kind: "page", targetId: "p_hidden" } }), { type: "pageLink", attrs: { pageId: "p_hidden" } })).toBe(
      "[\\@someone](fw-mention:user/u_gone)[a page](fw-mention:page/p_hidden)\n\n[a page](fw-page:p_hidden)",
    );
  });

  it("lists what it can't keep, and only that", () => {
    const lost = (...content: Json[]) => writeMarkdown(doc(...content), names).lost;
    expect(lost(p(t("a")), p(), p(t("b")))).toEqual(["empty-paragraph"]);
    expect(lost(p())).toEqual([]);
    expect(lost({ type: "bulletList", content: [item(p(), { type: "divider" })] })).toEqual([]);
    expect(lost({ type: "bulletList", content: [item(p(), p(t("x")))] })).toEqual(["empty-paragraph"]);
    // A task's box keeps its empty first line.
    expect(lost({ type: "todo", attrs: { checked: false }, content: [p(), p(t("x"))] })).toEqual([]);
    expect(lost({ type: "image", attrs: { url: "https://e.com/i.png", alt: "", width: 300 } })).toEqual(["image-width"]);
    expect(lost({ type: "code", attrs: { language: "c sharp" }, content: [t("a\rb")] })).toEqual(["code-carriage-return", "code-language"]);
    expect(lost({ type: "code", attrs: { language: "" } })).toEqual(["code-language"]);
    expect(lost(p(t("a\nb", "inlineCode")))).toEqual([]);
    for (const icon of ["", "\u0000", "a\u0085", "x".repeat(65)]) expect(lost({ type: "callout", attrs: { icon }, content: [p(t("x"))] }), icon).toEqual(["callout-icon"]);
    expect(lost({ type: "callout", attrs: { icon: "x".repeat(64) }, content: [p(t("x"))] })).toEqual([]);
    expect(lost(p({ type: "mention", attrs: { kind: "date", targetId: "2026-13-01" } }))).toEqual(["date-mention"]);
    expect(lost(p({ type: "mention", attrs: { kind: "date", targetId: "2024-02-29" } }))).toEqual([]);
    expect(lost({ type: "linkCard", attrs: { url: "https://e.com", title: "fw-card:https://e.com" } })).toEqual(["card-title"]);
    expect(lost({ type: "linkCard", attrs: { url: "https://e.com", title: "" } })).toEqual(["card-title"]);
    expect(lost({ type: "linkCard", attrs: { url: "https://e.com", title: "https://e.com" } })).toEqual(["card-title"]);
    expect(lost({ type: "linkCard", attrs: { url: "https://e.com", title: null } })).toEqual([]);
    expect(lost({ type: "table", content: [{ type: "tableRow", content: [cell(false, p(t("a")), p(t("b")))] }, { type: "tableRow", content: [cell(true, p(t("c")))] }] })).toEqual(["table-header", "table-cell-paragraphs"]);
    expect(lost({ type: "table", content: [{ type: "tableRow", content: [cell(true, p(t("a")))] }, { type: "tableRow", content: [{ ...cell(false, p(t("b"))), attrs: { header: false, align: "center" } }] }] })).toEqual(["table-align"]);
    for (const loss of Object.keys(LOSSES)) expect(LOSSES[loss as keyof typeof LOSSES]).not.toBe("");
  });
});

describe("edge cases", () => {
  it("escapes what Markdown would read as syntax, and nothing it wouldn't", () => {
    expect(escapeText("*_`[]<>|~&@#!\\", false, false)).toBe("\\*\\_\\`\\[\\]\\<\\>\\|\\~\\&\\@\\#\\!\\\\");
    expect(escapeText("plain words, 2.5 (ok)", false, false)).toBe("plain words, 2.5 (ok)");
    expect(escapeText("- a", true, false)).toBe("\\- a");
    expect(escapeText("+ a", true, false)).toBe("\\+ a");
    expect(escapeText("12. a", true, false)).toBe("12\\. a");
    expect(escapeText("12) a", true, false)).toBe("12\\) a");
    expect(escapeText("- a", false, false)).toBe("- a");
    expect(escapeText("see https://x.com or www.y.org", false, false)).toBe("see https\\://x.com or www\\.y.org");
  });

  it("keeps spaces at the edges of a block, and line breaks inside text", () => {
    expect(escapeText("  a\t", true, true)).toBe("&#32;&#32;a&#9;");
    expect(escapeText("   ", true, true)).toBe("&#32;&#32;&#32;");
    expect(escapeText("a\nb\rc", false, false)).toBe("a&#10;b&#13;c");
    expect(escapeText(" a ", false, false)).toBe(" a ");
  });

  it("writes marks as HTML where Markdown's delimiters wouldn't open or close", () => {
    expect(md(p(t(" spaced ", "bold")))).toBe("<strong> spaced </strong>");
    expect(md(p(t("\"quoted\"", "italic")))).toBe("<em>\\\"quoted\\\"</em>".replaceAll('\\"', '"'));
    expect(md(p(t("a", "bold"), t("b", "italic")))).toBe("**a**<em>b</em>");
    expect(md(p(t("a", "bold", "strike")))).toBe("<s>**a**</s>");
    expect(md(p(t("x", "inlineCode", "bold")))).toBe("<strong>`x`</strong>");
  });

  it("pads inline code that starts or ends with a backtick or space, and keeps a pipe in a table cell", () => {
    expect(md(p(t("`a`", "inlineCode")))).toBe("`` `a` ``");
    // CommonMark takes one space off each end of code that has one at both: so one more is written.
    expect(md(p(t(" a ", "inlineCode")))).toBe("`  a  `");
    expect(md(p(t(" a", "inlineCode")))).toBe("` a`");
    expect(md(p(t("  ", "inlineCode")))).toBe("`  `");
    expect(md({ type: "table", content: [{ type: "tableRow", content: [cell(true, p(t("a|b", "inlineCode")), p(t("c\\", "inlineCode")), p(t("d", "inlineCode")))] }] })).toBe(
      "| <code>a\\|b</code><br><br><code>c\\\\</code><br><br>`d` |\n| --- |",
    );
  });

  it("writes link addresses in angle brackets when they hold spaces or brackets, and escapes the rest", () => {
    expect(destination("https://e.com/a(b)")).toBe("<https://e.com/a(b)>");
    expect(destination("https://e.com/a b")).toBe("<https://e.com/a b>");
    expect(destination("https://e.com/?a=1&b=2")).toBe("https://e.com/?a=1\\&b=2");
    expect(destination("https://e.com/\\x")).toBe("https://e.com/\\\\x");
    expect(destination("")).toBe("<>");
    expect(md(p(link("one", "https://e.com"), link("two", "https://e.com", "bold"), link("three", "https://f.com")))).toBe("[one**two**](https://e.com)[three](https://f.com)");
  });

  it("alternates markers between lists of one kind next to each other, so they stay apart", () => {
    const bullets = { type: "bulletList", content: [item(p(t("a")))] };
    const numbers = { type: "orderedList", attrs: { start: 1 }, content: [item(p(t("b")))] };
    expect(md(bullets, bullets, bullets)).toBe("- a\n\n* a\n\n- a");
    expect(md(numbers, numbers)).toBe("1. b\n\n1) b");
    expect(md(bullets, p(), bullets)).toBe("- a\n\n* a");
    expect(md(bullets, { type: "todo", attrs: { checked: false }, content: [p(t("c"))] })).toBe("- a\n\n- [ ] c");
  });

  it("writes items and tasks that start empty, so what follows stays in them", () => {
    expect(md({ type: "bulletList", content: [item(p())] })).toBe("-");
    expect(md({ type: "bulletList", content: [item(p(), { type: "divider" })] })).toBe("-\n  ---");
    expect(md({ type: "todo", attrs: { checked: false }, content: [p()] })).toBe("- [ ]");
    expect(md({ type: "todo", attrs: { checked: true }, content: [p(), p(t("x"))] })).toBe("- [x]\n\n  x");
    expect(md({ type: "orderedList", attrs: { start: 10 }, content: [item(p(t("a")), p(t("b")))] })).toBe("10. a\n\n    b");
  });

  it("starts a toggle or callout's blocks after a blank line unless the first is text", () => {
    expect(md({ type: "toggle", content: [p(), { type: "bulletList", content: [item(p(t("x")))] }] })).toBe("> [!TOGGLE]\n>\n> - x");
    expect(md({ type: "toggle", content: [p()] })).toBe("> [!TOGGLE]");
    expect(md({ type: "callout", attrs: { icon: null }, content: [{ type: "divider" }] })).toBe("> [!CALLOUT]\n>\n> ---");
  });

  it("writes inline code holding a line break as HTML, the break kept", () => {
    expect(md(p(t("a\n*b", "inlineCode")))).toBe("<code>a&#10;\\*b</code>");
    expect(md({ type: "code", attrs: { language: null }, content: [t("a\r\nb\rc")] })).toBe("```\na\nb\nc\n```");
  });

  it("encodes ids so nothing in one can end its link", () => {
    expect(md(p({ type: "mention", attrs: { kind: "user", targetId: "a (b)!*'~/ %" } }))).toBe("[\\@someone](fw-mention:user/a%20%28b%29%21%2A%27%7E%2F%20%25)");
  });

  it("encodes a callout icon's spaces, brackets and percent signs", () => {
    expect(md({ type: "callout", attrs: { icon: "a b]%\\" }, content: [p(t("x"))] })).toBe("> [!CALLOUT a%20b%5D%25%5C]\n> x");
  });

  it("uses a tilde fence for a language with a backtick, and escapes a backslash or ampersand in it", () => {
    expect(md({ type: "code", attrs: { language: "a`b" }, content: [t("~~~\nx")] })).toBe("~~~~a`b\n~~~\nx\n~~~~");
    expect(md({ type: "code", attrs: { language: "a&b\\c" } })).toBe("```a\\&b\\\\c\n```");
  });

  it("writes code with a bracket in a link's text as HTML", () => {
    expect(md(p(link("]:", "https://e.com", "inlineCode"), link("x", "https://f.com", "inlineCode")))).toBe("[<code>\\]:</code>](https://e.com)[`x`](https://f.com)");
  });

  it("escapes a pipe in a link's address in a table cell, and only there", () => {
    const linked = p(link("x", "https://g.example/d?v=a|b"));
    expect(md({ type: "table", content: [{ type: "tableRow", content: [cell(true, linked)] }] })).toBe("| [x](https://g.example/d?v=a\\|b) |\n| --- |");
    expect(md(linked)).toBe("[x](https://g.example/d?v=a|b)");
  });

  it("writes a card's address whole, in angle brackets when it holds a parenthesis or `>`", () => {
    const card = (url: string) => md({ type: "linkCard", attrs: { url, title: "T" } });
    expect(card("https://a.com/a)b")).toBe("[T](<fw-card:https://a.com/a)b>)");
    expect(card("https://e.com/?q=(")).toBe("[T](<fw-card:https://e.com/?q=(>)");
    expect(card("https://e.com/x>")).toBe("[T](<fw-card:https://e.com/x\\>>)");
    expect(card("https://e.com/x")).toBe("[T](fw-card:https://e.com/x)");
  });

  it("writes marks around code that goes out as HTML as HTML too", () => {
    expect(md(p(t("a\na", "bold", "inlineCode"), t("b")))).toBe("<strong><code>a&#10;a</code></strong>b");
    expect(md(p(link("[x]", "https://e.com", "italic", "inlineCode")))).toBe("[<em><code>\\[x\\]</code></em>](https://e.com)");
  });

  it("pads code that starts and ends with a space unless it is only spaces", () => {
    expect(md(p(t(" \t ", "inlineCode")))).toBe("`  \t  `");
    expect(md(p(t("  ", "inlineCode")))).toBe("`  `");
  });

  it("percent-encodes every character of a callout icon that could be syntax", () => {
    const icon = (value: string) => md({ type: "callout", attrs: { icon: value }, content: [p(t("x"))] }).split("\n")[0];
    expect(icon("*a*")).toBe("> [!CALLOUT %2Aa%2A]");
    expect(icon("<b> a@b.co")).toBe("> [!CALLOUT %3Cb%3E%20a%40b%2Eco]");
    expect(icon("é\u00a0🔥")).toBe("> [!CALLOUT é%C2%A0🔥]");
  });

  it("makes a code fence longer than any run of its character in the code", () => {
    expect(md({ type: "code", attrs: { language: null }, content: [t("\t```")] })).toBe("````\n\t```\n````");
    expect(md({ type: "code", attrs: { language: null }, content: [t("a ``` b")] })).toBe("````\na ``` b\n````");
  });

  it("writes a quote with nothing in it as `>`", () => {
    expect(md({ type: "quote", content: [p()] })).toBe(">");
    expect(md({ type: "bulletList", content: [item(p(), { type: "quote", content: [p()] })] })).toBe("-\n  >");
  });

  it("writes an empty heading, and line breaks in headings and cells as <br>", () => {
    expect(md({ type: "heading", attrs: { level: 1 } })).toBe("#");
    expect(md({ type: "heading", attrs: { level: 3 }, content: [t("a"), { type: "hardBreak" }, t("b #")] })).toBe("### a<br>b \\#");
  });

  it("writes an empty document as nothing, with its one block listed", () => {
    const written = writeMarkdown(doc(p()), names);
    expect(written).toEqual({ markdown: "", blocks: [{ id: null, type: "paragraph", markdown: "" }], lost: [] });
  });
});

/** The same Markdown for a person to read (decision 0180). */
const shown = (...content: Json[]) => readable(doc(...content), names);
const SIGNS = "Welcome aboard! 5 * 3 = 15, snake_case, #1, a|b, <b>, [x], ~5, R&D, me@x.test, C:\\new, `tick`, https://x.test, www.x.test";

describe("positive: for a person to read", () => {
  it("writes text as it is, wherever it stands, where the other form escapes it", () => {
    expect(shown(p(t(SIGNS)))).toBe(SIGNS);
    expect(md(p(t(SIGNS)))).toContain("aboard\\! 5 \\* 3");
    expect(shown({ type: "heading", attrs: { level: 1 }, content: [t("What's new!")] }, { type: "quote", content: [p(t("Wow!"))] }, { type: "bulletList", content: [item(p(t("Go!")))] })).toBe("# What's new!\n\n> Wow!\n\n- Go!");
    for (const start of ["- not a list", "1. nor this", "+ this", "  spaces  "]) expect(shown(p(t(start)))).toBe(start);
  });

  it("writes marks as stars also beside a sign or another mark, and as code whatever is in it", () => {
    expect(md(p(t("Note:", "bold"), t(" read it")))).toBe("<strong>Note:</strong> read it");
    expect(shown(p(t("Note:", "bold"), t(" "), t("(why?)", "italic"), t(" "), t("Both!", "bold", "italic"), t(" "), t("Gone.", "strike"), t(" "), t("Old!", "bold", "strike")))).toBe("**Note:** *(why?)* ***Both!*** ~~Gone.~~ **~~Old!~~**");
    expect(shown(p(t("a\\nb*", "inlineCode"), t(" "), t("c", "underline")))).toBe("`a\\nb*` <u>c</u>");
    expect(shown(p(t("Run!", "inlineCode", "bold")))).toBe("**`Run!`**");
  });

  it("opens and closes a mark once around what else is in it", () => {
    expect(shown(p(t("Use ", "bold"), t("npm install", "bold", "inlineCode"), t(" first", "bold")))).toBe("**Use `npm install` first**");
    expect(shown(p(t("Note: ", "bold"), t("really", "bold", "italic"), t(" important", "bold")))).toBe("**Note: *really* important**");
    expect(shown(p(t("a", "italic"), t("b", "italic", "bold"), t("c", "bold")))).toBe("*a**b*****c**");
    // The longest goes around.
    expect(shown(p(t("a", "bold", "italic"), t(" b", "italic")))).toBe("***a** b*");
    expect(shown(p(t("See ", "bold"), link("the docs", "https://x.test", "bold"), t(" first", "bold")))).toBe("**See [the docs](https://x.test) first**");
    expect(shown(p(link("a ", "https://x.test"), link("b!", "https://x.test", "bold"), link("c", "https://y.test")))).toBe("[a **b!**](https://x.test)[c](https://y.test)");
    expect(shown(p(t("By ", "bold"), { type: "mention", attrs: { kind: "user", targetId: "u_1" }, marks: [{ type: "bold" }] } as Json, t("!")))).toMatch(/^\*\*By \[@Ada Lovelace\]\([^)]*\)\*\*!$/);
  });

  it("writes links, cards, images and names with their addresses as they are", () => {
    const url = "https://x.test/a_(b)?c=1&d=<e>";
    expect(shown(p(link("See this!", url)))).toBe(`[See this!](${url})`);
    expect(shown({ type: "linkCard", attrs: { url: "https://x.test/?a=1&b=2", title: "Sale!" } })).toBe("[Sale!](fw-card:https://x.test/?a=1&b=2)");
    expect(shown({ type: "image", attrs: { url: "https://x.test/a.png", alt: "Us!" } })).toBe("![Us!](https://x.test/a.png)");
  });
});

describe("negative: for a person to read", () => {
  it("leaves code blocks and the parts of the Markdown itself as they were", () => {
    const blocks: Json[] = [
      { type: "code", attrs: { language: "js" }, content: [t('print("a\\nb!");\n**x**')] },
      { type: "todo", attrs: { checked: true }, content: [p(t("done"))] },
      { type: "callout", attrs: { icon: null }, content: [p(t("Mind this"))] },
      { type: "divider" },
    ];
    expect(shown(...blocks)).toBe(md(...blocks));
  });

  it("changes nothing in what is written to be read back", () => {
    readable(doc(p(t("Wow!"))), names);
    expect(md(p(t("Wow!"), { type: "hardBreak" }, t("B:", "bold")))).toBe("Wow\\!<br><strong>B:</strong>");
  });
});

describe("edge cases: for a person to read", () => {
  it("puts a line break in text on a new line, in its quote or list, but not in a heading or a cell", () => {
    const broken: Json[] = [t("One!"), { type: "hardBreak" }, t("Two")];
    expect(shown(p(...broken))).toBe("One!\nTwo");
    expect(shown({ type: "quote", content: [p(...broken)] }, { type: "bulletList", content: [item(p(...broken))] })).toBe("> One!\n> Two\n\n- One!\n  Two");
    expect(shown({ type: "heading", attrs: { level: 1 }, content: broken })).toBe("# One!<br>Two");
    expect(shown({ type: "table", content: [{ type: "tableRow", content: [cell(true, p(...broken))] }] })).toBe("| One!<br>Two |\n| --- |");
  });

  it("breaks a line that ends inside text, as the page does, but not in a heading, a cell or a name", () => {
    expect(shown(p(t("Roses are red\r\nViolets are blue")), { type: "quote", content: [p(t("a\nb"))] })).toBe("Roses are red\nViolets are blue\n\n> a\n> b");
    expect(shown({ type: "heading", attrs: { level: 2 }, content: [t("a\nb")] }, { type: "table", content: [{ type: "tableRow", content: [cell(true, p(t("c\nd")))] }] })).toBe("## a b\n\n| c d |\n| --- |");
    expect(shown({ type: "image", attrs: { url: "https://x.test/a.png", alt: "Us\nboth" } })).toBe("![Us both](https://x.test/a.png)");
  });

  it("keeps a table's columns apart where a cell has a pipe", () => {
    expect(shown({ type: "table", content: [{ type: "tableRow", content: [cell(true, p(t("a|b!"))), cell(true, p(t("c|d\\", "inlineCode")))] }] })).toBe("| a\\|b! | `c\\|d\\` |\n| --- | --- |");
  });

  it("writes nothing for nothing", () => {
    expect(shown(p())).toBe("");
  });
});
