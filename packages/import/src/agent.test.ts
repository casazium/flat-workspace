import { isSafeUrl, parseDoc, schema } from "@workspace/editor";
import { ALERTS, isDate, isIcon, writeMarkdown, type Loss, type Names } from "@workspace/export";
import fc from "fast-check";
import { Fragment, type Node as PMNode } from "prosemirror-model";
import { describe, expect, it } from "vitest";
import { agentTarget, newBlockId, readAgentMarkdown, type AgentLookup } from "./agent.ts";
import { ALERT_ICONS, readMarkdown } from "./readers/markdown.ts";
import { ReaderLimit } from "./types.ts";

type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; marks?: { type: string; attrs?: Record<string, unknown> }[]; text?: string };

const ATTACHMENTS: Record<string, { name: string; size: number }> = { a_1: { name: "report.pdf", size: 120 }, "a/2 %": { name: "chart [final].png", size: 9 } };
const names: Names = { user: (id) => `Person ${id}`, page: (id) => `Page ${id}` };
const lookup: AgentLookup = { page: (id) => `Page ${id}`, user: () => true, attachment: (id) => ATTACHMENTS[id] ?? null, image: () => true };

const t = (text: string, ...marks: string[]): Json => ({ type: "text", text, ...(marks.length > 0 ? { marks: marks.map((type) => ({ type })) } : {}) });
const p = (...content: Json[]): Json => ({ type: "paragraph", ...(content.length > 0 ? { content } : {}) });
const read = (text: string, with_: Partial<AgentLookup> = {}) => readAgentMarkdown(text, { ...lookup, ...with_ });
const strip = (node: Json): Json => {
  const { attrs, content, ...rest } = node;
  const kept = attrs === undefined ? {} : Object.fromEntries(Object.entries(attrs).filter(([k]) => k !== "id"));
  return { ...rest, ...(Object.keys(kept).length > 0 ? { attrs: kept } : {}), ...(content ? { content: content.map(strip) } : {}) };
};
const docOf = (blocks: Json[]): PMNode => schema.nodeFromJSON({ type: "doc", content: blocks });
const shape = (node: PMNode) => JSON.stringify(strip(node.toJSON() as Json));

// Arbitrary documents of our schema, heavy on what Markdown treats as syntax.
const SYNTAX = [..."ab *_`[]<>|~&@#!\\-+=.:/()1 \t\n\r\"'é漢🔥"];
const words = fc.oneof(
  fc.string({ unit: fc.constantFrom(...SYNTAX), minLength: 1, maxLength: 10 }),
  fc.string({ unit: "grapheme", minLength: 1, maxLength: 6 }),
  fc.constantFrom("http://x.com", "www.y.org", "a@b.co", "1. x", "# h", "- l", "> q", "[!NOTE]", "[ ]", "&amp;", "    code", "***", "<br>", "---", "| a |", "[x](fw-page:p_1)"),
  // Right-to-left and mixed text, with the marks that steer its direction.
  fc.constantFrom("שלום", "مرحبا *x*", "abc שלום 123", "\u200fא_b\u200e", "١٢. נ"),
);
const HREFS = [
  "https://example.com",
  "https://example.com/a(b)",
  "https://example.com/a b",
  "mailto:a@b.co",
  "https://e.com/?q=1&r=&amp;",
  "http://e.com/\\x",
  "https://g.example/d?var=a|b",
  "https://a.com/a)b",
  "https://e.com/?q=(",
  "https://e.com/x>",
  "https://e.com/<x>*_`~",
].filter((h) => isSafeUrl(h));
const MARKS = ["bold", "italic", "underline", "strike", "inlineCode"];
const textNode = fc.record({ text: words, marks: fc.subarray(MARKS), href: fc.option(fc.constantFrom(...HREFS), { freq: 3 }) }).map(({ text, marks, href }): Json => {
  const value = text;
  const all = [...marks.map((type) => ({ type })), ...(href === null ? [] : [{ type: "link", attrs: { href } }])];
  return { type: "text", text: value, ...(all.length > 0 ? { marks: all } : {}) };
});
const atom = fc.oneof(
  fc.constant<Json>({ type: "hardBreak" }),
  fc.record({ kind: fc.constantFrom("user", "page"), id: fc.constantFrom("u_1", "p/2 %x", "id with ] and )") }).map(({ kind, id }): Json => ({ type: "mention", attrs: { kind, targetId: id } })),
  fc.constantFrom("2026-12-14", "2024-02-29", "2026-13-01", "2026-02-30", "tomorrow").map((d): Json => ({ type: "mention", attrs: { kind: "date", targetId: d } })),
);
const inlines = fc.array(fc.oneof({ weight: 4, arbitrary: textNode }, { weight: 1, arbitrary: atom }), { maxLength: 5 });
const paragraph = inlines.map((content): Json => ({ type: "paragraph", ...(content.length > 0 ? { content } : {}) }));
const heading = fc.record({ level: fc.constantFrom(1, 2, 3), content: inlines }).map(({ level, content }): Json => ({ type: "heading", attrs: { level }, ...(content.length > 0 ? { content } : {}) }));
const code = fc.record({ language: fc.constantFrom(null, "ts", "c++", "a`b", "x&y", "~"), text: fc.string({ unit: fc.constantFrom(..."ab `~\n\r \t\\&"), maxLength: 14 }) }).map(
  ({ language, text }): Json => ({ type: "code", attrs: { language }, ...(text === "" ? {} : { content: [{ type: "text", text }] }) }),
);
const leaf = fc.oneof(
  fc.constant<Json>({ type: "divider" }),
  fc.constantFrom("a_1", "a/2 %").map((id): Json => ({ type: "file", attrs: { attachmentId: id, name: ATTACHMENTS[id]!.name, size: ATTACHMENTS[id]!.size } })),
  fc.record({ id: fc.constantFrom("a_1", "a/2 %"), alt: words }).map(({ id, alt }): Json => ({ type: "image", attrs: { attachmentId: id, alt } })),
  fc.record({ url: fc.constantFrom("https://e.com/i.png", "https://e.com/a%20b(1)&x.png"), alt: fc.option(words, { nil: "" }) }).map(({ url, alt }): Json => ({ type: "image", attrs: { url, alt } })),
  fc.constantFrom("p_1", "p/2 %x").map((id): Json => ({ type: "pageLink", attrs: { pageId: id } })),
  fc
    .record({ url: fc.constantFrom(...HREFS), title: fc.option(fc.oneof(words, fc.constantFrom("", "  spaced  ", ...HREFS, ...HREFS.map((h) => `fw-card:${h}`)))) })
    .map(({ url, title }): Json => ({ type: "linkCard", attrs: { url, title } })),
);
const cellAttrs = fc.record({ header: fc.boolean(), align: fc.constantFrom(null, "left", "center", "right") });
const table = fc
  .record({ width: fc.integer({ min: 1, max: 3 }), height: fc.integer({ min: 1, max: 3 }) })
  .chain(({ width, height }) =>
    fc.array(fc.array(fc.record({ attrs: cellAttrs, content: fc.array(paragraph, { minLength: 1, maxLength: 2 }) }), { minLength: width, maxLength: width }), { minLength: height, maxLength: height }),
  )
  .map((rows): Json => ({ type: "table", content: rows.map((cells) => ({ type: "tableRow", content: cells.map((c) => ({ type: "tableCell", attrs: c.attrs, content: c.content })) })) }));

/** A list item: its first block a paragraph, as the editor keeps them. */
const listItem = (content: Json[]): Json => ({ type: "listItem", content: [content[0]!.type === "paragraph" ? content[0]! : p(), ...content.slice(content[0]!.type === "paragraph" ? 1 : 0)] });
const icons = fc.oneof(
  fc.constantFrom(null, "", "🔥", "a b]%", "%2Aa%2A", "*a*", "_x_", "~~s~~", "<b>", "&amp;", "http://x.com", "www.a.b", "a@b.co", "\u0000", "x".repeat(65), "x".repeat(64), ...Object.values(ALERTS)),
  fc.string({ unit: fc.constantFrom(...SYNTAX, "%", "]", "\u0007", "\u00a0", "\u2028"), minLength: 1, maxLength: 8 }),
);
const { block } = fc.letrec<{ block: Json; blocks: Json[] }>((tie) => ({
  block: fc.oneof(
    { maxDepth: 3, depthSize: "small" },
    { weight: 6, arbitrary: paragraph },
    heading,
    code,
    leaf,
    table,
    fc.array(tie("blocks"), { minLength: 1, maxLength: 2 }).map((items): Json => ({ type: "bulletList", content: items.map(listItem) })),
    fc.record({ start: fc.integer({ min: 1, max: 1_000_000 }), items: fc.array(tie("blocks"), { minLength: 1, maxLength: 2 }) }).map(({ start, items }): Json => ({ type: "orderedList", attrs: { start }, content: items.map(listItem) })),
    fc.record({ checked: fc.boolean(), rest: tie("blocks"), first: paragraph }).map(({ checked, first, rest }): Json => ({ type: "todo", attrs: { checked }, content: [first, ...rest.slice(0, 1)] })),
    fc.record({ first: paragraph, rest: tie("blocks") }).map(({ first, rest }): Json => ({ type: "toggle", content: [first, ...rest] })),
    tie("blocks").map((content): Json => ({ type: "quote", content })),
    fc.record({ icon: icons, content: tie("blocks") }).map(({ icon, content }): Json => ({ type: "callout", attrs: { icon }, content })),
  ),
  blocks: fc.array(tie("block"), { minLength: 1, maxLength: 3 }),
}));
// Each one as the editor would accept it, so the generator can't make a document no page could hold.
const documents = fc.array(block, { minLength: 1, maxLength: 5 }).map((blocks) => parseDoc({ type: "doc", content: blocks }));

/**
 * The document as reading back what was written should give it, from LOSSES in packages/export: what Markdown can't
 * keep, and nothing else. Built again through Fragment.fromArray, which joins neighbouring text with the same marks.
 */
function expected(node: PMNode): PMNode {
  const children: PMNode[] = [];
  node.forEach((child) => children.push(expected(child)));
  const name = node.type.name;
  let content = children;
  if (name === "table") {
    content = children.map((row, r) => {
      const cells: PMNode[] = [];
      row.forEach((cell, _o, c) => {
        const inline: PMNode[] = [];
        cell.forEach((para, _p, i) => {
          if (i > 0) inline.push(schema.nodes["hardBreak"]!.create(), schema.nodes["hardBreak"]!.create());
          para.forEach((n) => inline.push(n));
        });
        const align = children[0]!.child(c).attrs["align"];
        cells.push(schema.nodes["tableCell"]!.create({ header: r === 0, align }, schema.nodes["paragraph"]!.create(null, Fragment.fromArray(inline))));
      });
      return row.type.create(row.attrs, Fragment.fromArray(cells));
    });
  } else if (!node.isTextblock && name !== "tableRow" && name !== "tableCell" && !node.isAtom && name !== "code") {
    const kept = children.filter((c, i) => c.type.name !== "paragraph" || c.childCount > 0 || (i === 0 && name === "todo"));
    const opens = ["listItem", "todo", "toggle"].includes(name);
    if (opens && kept[0]?.type.name !== "paragraph") kept.unshift(schema.nodes["paragraph"]!.create());
    if (!opens && kept.length === 0) kept.push(schema.nodes["paragraph"]!.create());
    content = kept;
  }
  let attrs = node.attrs;
  if (name === "image") attrs = { ...attrs, width: null };
  if (name === "code") {
    const first = ((attrs["language"] as string | null) ?? "").split(/\s/)[0]!;
    attrs = { ...attrs, language: first === "" ? null : first };
    const text = node.textContent.replace(/\r\n?/g, "\n");
    return node.type.create(attrs, text === "" ? null : schema.text(text));
  }
  if (name === "callout" && attrs["icon"] !== null && !isIcon(attrs["icon"] as string)) attrs = { ...attrs, icon: null };
  if (name === "linkCard" && (attrs["title"] === "" || attrs["title"] === attrs["url"] || attrs["title"] === `fw-card:${attrs["url"] as string}`)) attrs = { ...attrs, title: null };
  if (name === "mention" && attrs["kind"] === "date" && !isDate(attrs["targetId"] as string)) return schema.text(attrs["targetId"] as string);
  if (node.isText) return node;
  return node.type.create(attrs, Fragment.fromArray(content), node.marks);
}

describe("positive", () => {
  it("reads back what the writer wrote: the same document, but for the losses it lists", () => {
    fc.assert(
      fc.property(documents, (doc) => {
        const written = writeMarkdown(doc, names);
        const back = docOf(read(written.markdown).blocks as Json[]);
        expect(shape(back)).toBe(shape(expected(doc)));
        // Nothing is lost without a word: with no loss listed, the document comes back as it was.
        if (written.lost.length === 0) expect(shape(back)).toBe(shape(doc));
      }),
      { numRuns: 400 },
    );
    // 400 documents take about a second here, but CI's shared runners have run them some 17 times
    // slower than that, past the 20-second default.
  }, 60_000);

  it("gives every block a new id, unique, and a document the editor accepts", () => {
    fc.assert(
      fc.property(documents, (doc) => {
        const { blocks } = read(writeMarkdown(doc, names).markdown);
        const back = parseDoc({ type: "doc", content: blocks });
        const ids: string[] = [];
        back.descendants((n) => {
          if (n.attrs["id"] !== undefined) ids.push(n.attrs["id"] as string);
        });
        expect(ids.every((id) => /^b_[A-Za-z0-9_-]{16}$/.test(id))).toBe(true);
        expect(new Set(ids).size).toBe(ids.length);
      }),
      { numRuns: 100 },
    );
  });

  it("reads the dialect's forms into our blocks", () => {
    const { blocks, changed } = read(
      [
        "[@Ada](fw-mention:user/u_1) met [x](fw-mention:page/p_1) on [date](fw-mention:date/2026-12-14)",
        "[Plans](fw-page:p_1)",
        "[Example](fw-card:https://example.com)",
        "[whatever](fw-file:a_1)",
        "![chart](fw-file:a_1)",
        "> [!TOGGLE]\n> Head\n>\n> body",
        "> [!CALLOUT 🔥]\n> Hot",
        "> [!tip]\n> Lower case",
        "- [ ]",
        "<u>under</u>",
      ].join("\n\n"),
    );
    expect(changed).toEqual([]);
    expect(blocks.map((b) => strip(b as Json))).toEqual([
      p({ type: "mention", attrs: { kind: "user", targetId: "u_1" } }, t(" met "), { type: "mention", attrs: { kind: "page", targetId: "p_1" } }, t(" on "), { type: "mention", attrs: { kind: "date", targetId: "2026-12-14" } }),
      { type: "pageLink", attrs: { pageId: "p_1" } },
      { type: "linkCard", attrs: { url: "https://example.com", title: "Example" } },
      { type: "file", attrs: { attachmentId: "a_1", name: "report.pdf", size: 120 } },
      { type: "image", attrs: { attachmentId: "a_1", alt: "chart" } },
      { type: "toggle", content: [p(t("Head")), p(t("body"))] },
      { type: "callout", attrs: { icon: "🔥" }, content: [p(t("Hot"))] },
      { type: "callout", attrs: { icon: ALERT_ICONS["TIP"] }, content: [p(t("Lower case"))] },
      { type: "todo", attrs: { checked: false }, content: [p()] },
      p(t("under", "underline")),
    ]);
  });

  it("doesn't report as changes what the dialect reads as meant: a list of tasks and items split, an item starting with a list", () => {
    const { blocks, changed } = read("- a\n- [ ] b\n\n> [!TOGGLE]\n>\n> - x");
    expect(blocks.map((b) => (b as Json).type)).toEqual(["bulletList", "todo", "toggle"]);
    expect(changed).toEqual([]);
  });

  it("keeps a model's bare address a link, and the writer's escaped one text", () => {
    const { blocks } = read("see https://example.com and https\\://example.org");
    expect(strip(blocks[0] as Json)).toEqual(p(t("see "), { type: "text", text: "https://example.com", marks: [{ type: "link", attrs: { href: "https://example.com" } }] }, t(" and https://example.org")));
  });

  it("writes GitHub's alerts with the icons the importer reads them as", () => {
    expect(ALERTS).toEqual(ALERT_ICONS);
  });

  it("makes ids as the editor does", () => {
    expect(newBlockId()).toMatch(/^b_[A-Za-z0-9_-]{16}$/);
    expect(newBlockId()).not.toBe(newBlockId());
  });
});

describe("negative", () => {
  it("keeps as text whatever the person can't name: someone outside, a page they can't read, an attachment not of this page", () => {
    const { blocks, changed } = read("[@Eve](fw-mention:user/u_out) [Secret](fw-mention:page/p_hidden) [Gone](fw-page:p_hidden)\n\n[Gone](fw-page:p_hidden)\n\n[f](fw-file:a_other)", {
      user: (id) => id !== "u_out",
      page: (id) => (id === "p_hidden" ? null : "Page"),
    });
    expect(blocks.map((b) => strip(b as Json))).toEqual([p(t("@Eve Secret Gone")), p(t("Gone")), p(t("f"))]);
    expect(changed.map((c) => c.code)).toEqual(["link-unresolved"]);
  });

  it("refuses a date that isn't one, a card to an unsafe address, and broken encodings", () => {
    for (const href of ["fw-mention:date/2026-02-30", "fw-mention:date/2026-13-01", "fw-mention:date/2026-00-10", "fw-mention:date/2026-01-32", "fw-mention:date/tomorrow", "fw-mention:other/x", "fw-mention:user/%E0%A4%A", "fw-mention:user/", "fw-page:%", "fw-file:", "fw-card:javascript:alert(1)", "javascript:alert(1)"]) {
      expect(agentTarget(href, lookup).kind, href).toBe("unresolved");
    }
    expect(agentTarget("https://example.com/a b", lookup)).toEqual({ kind: "external", href: "https://example.com/a%20b" });
  });

  it("reads a date mention of a month that doesn't exist as its text, without throwing", () => {
    expect(read("[when](fw-mention:date/2026-13-01)").blocks.map((b) => strip(b as Json))).toEqual([p(t("when"))]);
  });

  it("reads a callout icon that is too long or holds control characters as no icon", () => {
    const icon = (marker: string) => (strip(read(`> [!CALLOUT ${marker}]\n> x`).blocks[0] as Json).attrs ?? {})["icon"] ?? null;
    expect(icon("%00")).toBeNull();
    expect(icon("%07a")).toBeNull();
    expect(icon("x".repeat(65))).toBeNull();
    expect(icon("%".repeat(3))).toBe("%%%");
    expect(icon("x".repeat(64))).toBe("x".repeat(64));
  });

  it("keeps an image from an address the page didn't already show as a link to it", () => {
    const { blocks, changed } = read("![tracker](https://evil.example/p?data=secret)\n\n![](https://evil.example/q)", { image: () => false });
    expect(blocks.map((b) => strip(b as Json))).toEqual([
      p({ type: "text", text: "tracker", marks: [{ type: "link", attrs: { href: "https://evil.example/p?data=secret" } }] }),
      p({ type: "text", text: "https://evil.example/q", marks: [{ type: "link", attrs: { href: "https://evil.example/q" } }] }),
    ]);
    expect(changed.map((c) => c.code)).toEqual(["image-not-kept"]);
  });

  it("throws past the importer's limits", () => {
    expect(() => read(`${"> ".repeat(500)}deep`)).toThrow(ReaderLimit);
  });

  it("leaves people's own files as they were: the dialect is never read in an import", () => {
    const page = readMarkdown("> [!TOGGLE]\n> x\n\n> [!CALLOUT 🔥]\n> y\n\n- [ ]\n\n[a](fw-page:p_1)", "a.md");
    expect(page.blocks.map((b) => b.k)).toEqual(["quote", "quote", "list", "paragraph"]);
  });
});

describe("edge cases", () => {
  it("gives one empty paragraph for no text, or only blank lines", () => {
    expect(read("").blocks.map((b) => strip(b as Json))).toEqual([p()]);
    expect(read("\n\n  \n").blocks.map((b) => strip(b as Json))).toEqual([p()]);
  });

  it("reads `---` at the start as a divider, not front matter", () => {
    expect(read("---\ntitle: x\n---\n").blocks.map((b) => (b as Json).type)).toEqual(["divider", "heading"]);
  });

  it("keeps an escaped marker or box as text", () => {
    const { blocks } = read("> \\[!TOGGLE]\n> x\n\n- \\[ ]");
    expect(blocks.map((b) => strip(b as Json))).toEqual([{ type: "quote", content: [p(t("[!TOGGLE]\nx"))] }, { type: "bulletList", content: [{ type: "listItem", content: [p(t("[ ]"))] }] }]);
  });

  it("ignores a link's label for pages and files, and keeps a card's label as its title only when it isn't the address", () => {
    const { blocks } = read("[Not the title](fw-page:p_1)\n\n[https://example.com](fw-card:https://example.com)\n\n[](fw-card:https://example.com)\n\nin [line](fw-card:https://example.com) and [f](fw-file:a_1) to [Any label](fw-page:p_1)");
    expect(blocks.map((b) => strip(b as Json))).toEqual([
      { type: "pageLink", attrs: { pageId: "p_1" } },
      { type: "linkCard", attrs: { url: "https://example.com", title: null } },
      { type: "linkCard", attrs: { url: "https://example.com", title: null } },
      p(t("in "), { type: "text", text: "line", marks: [{ type: "link", attrs: { href: "https://example.com" } }] }, t(" and f to "), { type: "mention", attrs: { kind: "page", targetId: "p_1" } }),
    ]);
  });

  it("gives a file whose size isn't known no size", () => {
    const { blocks } = read("[x](fw-file:a_9)", { attachment: () => ({ name: "notes.txt", size: null }) });
    expect(strip(blocks[0] as Json)).toEqual({ type: "file", attrs: { attachmentId: "a_9", name: "notes.txt", size: null } });
  });

  it("reads an empty task with blocks under it, and a checked one", () => {
    expect(read("- [x]\n\n  more").blocks.map((b) => strip(b as Json))).toEqual([{ type: "todo", attrs: { checked: true }, content: [p(), p(t("more"))] }]);
  });

  it("decodes a callout icon, and keeps one that won't decode", () => {
    expect(read("> [!CALLOUT a%20b]\n> x").blocks.map((b) => (b as Json).attrs?.["icon"])).toEqual(["a b"]);
    expect(read("> [!CALLOUT %E0%A4%A]\n> x").blocks.map((b) => (b as Json).attrs?.["icon"])).toEqual(["%E0%A4%A"]);
  });

  it("brings carriage returns in code back as line breaks, as LOSSES says, and keeps a line break in inline code", () => {
    const losses = (content: Json[]): Loss[] => [...writeMarkdown(docOf(content), names).lost];
    const crlf = docOf([{ type: "quote", content: [{ type: "code", attrs: { language: null }, content: [t("a\r\nb\rc\r```")] }] }]);
    expect(losses([crlf.firstChild!.toJSON() as Json])).toEqual(["code-carriage-return"]);
    expect(docOf(read(writeMarkdown(crlf, names).markdown).blocks as Json[]).firstChild!.textContent).toBe("a\nb\nc\n```");
    const inline = docOf([{ type: "bulletList", content: [{ type: "listItem", content: [p(t("a\n# b|c", "inlineCode", "bold"))] }] }]);
    expect(losses([inline.firstChild!.toJSON() as Json])).toEqual([]);
    expect(shape(docOf(read(writeMarkdown(inline, names).markdown).blocks as Json[]))).toBe(shape(inline));
  });
});
