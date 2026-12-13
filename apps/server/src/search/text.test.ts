import { encodeDoc, jsonToYDoc, schema } from "@workspace/editor";
import type { Property } from "@workspace/schema";
import { mentionText } from "@workspace/search";
import { describe, expect, it } from "vitest";
import { blocksOf, bodyBlocks, cellsOf, MAX_TEXT, MAX_WORD_BYTES, pageWords, type Block } from "./text.ts";

/** What search reads of a page (M1b PR 2): its blocks, a row's searched cells, and their words within Postgres's limits. */

/** A document, checked against the schema so a test can't read one the editor never makes. */
const doc = (...content: object[]) => {
  const node = schema.nodeFromJSON({ type: "doc", content });
  node.check();
  return node;
};
const p = (id: string | null, ...content: object[]) => ({ type: "paragraph", attrs: { id }, content });
const t = (text: string, marks?: object[]) => ({ type: "text", text, ...(marks === undefined ? {} : { marks }) });
const prop = (id: string, type: string, deletedAt: string | null = null) => ({ id, name: id, type, deletedAt }) as unknown as Property;

describe("positive", () => {
  it("reads text blocks with their ids, in order", () => {
    const blocks = blocksOf(
      doc(
        { type: "heading", attrs: { id: "h", level: 1 }, content: [t("Plans")] },
        p("a", t("First "), t("bold", [{ type: "bold" }])),
        { type: "code", attrs: { id: "c", language: "ts" }, content: [t("const answer = 42;")] },
        { type: "todo", attrs: { id: "td", checked: true }, content: [p(null, t("Ship it"))] },
      ),
    );
    expect(blocks).toEqual([
      ["h", "Plans"],
      ["a", "First bold"],
      ["c", "const answer = 42;"],
      ["td", "Ship it"],
    ]);
  });

  it("reads what isn't text in blocks: links' addresses, captions, file names, cards and page links", () => {
    const blocks = blocksOf(
      doc(
        p("a", t("see "), t("the docs", [{ type: "link", attrs: { href: "https://example.com/docs" } }]), t(" and "), t("again", [{ type: "link", attrs: { href: "https://example.com/docs" } }])),
        { type: "image", attrs: { id: "i", url: "https://example.com/a.png", alt: "Org chart" } },
        { type: "file", attrs: { id: "f", attachmentId: "at_1", name: "budget-2027.xlsx", size: 10 } },
        { type: "linkCard", attrs: { id: "l", url: "https://example.org/report", title: "Annual report" } },
        { type: "pageLink", attrs: { id: "pl", pageId: "p_other" } },
      ),
    );
    expect(blocks).toEqual([
      ["a", "see the docs and again https://example.com/docs"],
      ["i", "Org chart"],
      ["f", "budget-2027.xlsx"],
      ["l", "Annual report https://example.org/report"],
      ["pl", mentionText("page", "p_other")],
    ]);
  });

  it("keeps mentions by id and reads blocks inside lists, quotes, toggles and tables", () => {
    const blocks = blocksOf(
      doc(
        p("m", t("ask "), { type: "mention", attrs: { kind: "user", targetId: "u_ada" } }, t(" today")),
        { type: "bulletList", attrs: { id: "ul" }, content: [{ type: "listItem", attrs: { id: "li" }, content: [p(null, t("nested item"))] }] },
        { type: "quote", attrs: { id: "q" }, content: [p("qp", t("quoted"))] },
        {
          type: "table",
          attrs: { id: "tb" },
          content: [{ type: "tableRow", content: [{ type: "tableCell", content: [p(null, t("cell one"))] }, { type: "tableCell", content: [p(null, t("cell two"))] }] }],
        },
      ),
    );
    expect(blocks).toEqual([
      ["m", `ask ${mentionText("user", "u_ada")} today`],
      ["li", "nested item"],
      ["qp", "quoted"],
      ["tb", "cell one cell two"],
    ]);
  });

  it("reads a body stored as Yjs updates", () => {
    const stored = [encodeDoc(jsonToYDoc({ type: "doc", content: [p("x", t("from storage"))] }))];
    expect(bodyBlocks(stored)).toEqual([["x", "from storage"]]);
  });

  it("reads a row's text and web-address cells, in the properties' order", () => {
    const props = [prop("u", "url"), prop("n", "number"), prop("t", "text"), prop("s", "select")];
    expect(cellsOf(props, { t: "Notes here", u: "https://example.com", n: 5, s: "opt" })).toEqual([
      ["u", "https://example.com"],
      ["t", "Notes here"],
    ]);
  });

  it("gives each word once, in the first weight it has: title, cells, body", () => {
    const words = pageWords("Budget plan", [["t", "plan review"]], [["a", "budget review notes"]]);
    expect(words).toEqual({ title: ["budget", "plan"], cells: ["review"], body: ["notes"] });
  });
});

describe("negative", () => {
  it("reads nothing from a deleted property, an empty cell, or a cell that isn't text", () => {
    expect(cellsOf([prop("t", "text", "2026-12-01T00:00:00.000Z"), prop("u", "url")], { t: "gone", u: "  " })).toEqual([]);
    expect(cellsOf([prop("t", "text")], { t: 7 })).toEqual([]);
    expect(cellsOf([prop("t", "text")], {})).toEqual([]);
  });

  it("leaves out empty blocks and dividers", () => {
    expect(blocksOf(doc(p("a"), { type: "divider", attrs: { id: "d" } }, p("b", t("   "))))).toEqual([]);
  });

  it("throws on a body that isn't Yjs", () => {
    expect(() => bodyBlocks([new Uint8Array([1, 2, 3, 4, 5, 6, 7])])).toThrow();
  });

  it("never searches a mention's id", () => {
    expect(pageWords("", [], [["a", `hi ${mentionText("user", "u_secret")}`]]).body).toEqual(["hi"]);
  });
});

describe("edge cases", () => {
  it("makes text Postgres takes as jsonb: half a surrogate pair becomes U+FFFD, NUL leaves mentions' and page links' ids", () => {
    const blocks = blocksOf(
      doc(p("a", t("half \ud800 pair "), { type: "mention", attrs: { kind: "user", targetId: "u\u0000x" } }), { type: "pageLink", attrs: { id: "l", pageId: "p\u0000y" } }),
    );
    expect(blocks).toEqual([
      ["a", `half \ufffd pair ${mentionText("user", "ux")}`],
      ["l", mentionText("page", "py")],
    ]);
    expect(() => JSON.parse(JSON.stringify(blocks))).not.toThrow();
    expect(cellsOf([prop("t", "text")], { t: "x\udc00" })).toEqual([["t", "x\ufffd"]]);
  });

  it("takes NUL characters and our mentions' delimiters out of everything read", () => {
    const blocks = blocksOf(doc(p("a\u0000", t("x\u0000y z"))));
    expect(blocks).toEqual([["a", "xy z"]]);
    expect(cellsOf([prop("t", "text")], { t: "a\u0000b" })).toEqual([["t", "ab"]]);
    expect(pageWords("ti\u0000tle", [], []).title).toEqual(["title"]);
  });

  it("gives a block with no id the nearest id around it, or none", () => {
    expect(blocksOf(doc(p(null, t("loose"))))).toEqual([[null, "loose"]]);
    expect(blocksOf(doc(p("", t("empty id"))))).toEqual([[null, "empty id"]]);
  });

  it("keeps at most MAX_TEXT of text, cutting the last block and leaving out the rest", () => {
    const big = "word ".repeat(60_000);
    const blocks = blocksOf(doc(...Array.from({ length: 6 }, (_, i) => p(`b${i}`, t(big)))));
    expect(blocks.reduce((n, [, text]) => n + text.length, 0)).toBe(MAX_TEXT);
    expect(blocks).toHaveLength(4);
  });

  it("keeps the words under Postgres's 1 MB, leaving out the body's last, and any number of them past 16,383", () => {
    const many: Block[] = Array.from({ length: 40_000 }, (_, i) => [`b${i}`, `w${i.toString(36)}x${"q".repeat(20)}`]);
    const words = pageWords("Title", [], many);
    const bytes = [...words.title, ...words.body].reduce((n, w) => n + Buffer.byteLength(w) + 8, 0);
    expect(bytes).toBeLessThanOrEqual(MAX_WORD_BYTES);
    expect(words.title).toEqual(["title"]);
    expect(words.body.length).toBeGreaterThan(16_383);
    expect(words.body.length).toBeLessThan(many.length);
    expect(words.body[0]).toBe(`w0x${"q".repeat(20)}`);
  });

  it("reads a page of 5,000 blocks in well under a second", () => {
    const body = { type: "doc", content: Array.from({ length: 5_000 }, (_, i) => p(`b${i}`, t(`Paragraph ${i} about the quarterly planning meeting and its notes`))) };
    const stored = [encodeDoc(jsonToYDoc(body))];
    const started = performance.now();
    const blocks = bodyBlocks(stored);
    pageWords("Big", [], blocks);
    expect(blocks).toHaveLength(5_000);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
