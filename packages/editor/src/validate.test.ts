import { describe, expect, it } from "vitest";
import { isSafeUrl as isSafeUrlFromUrl } from "./url.ts";
import { DocumentError, isSafeUrl, parseDoc } from "./validate.ts";

const p = (text = "x", extra: Record<string, unknown> = {}) => ({ type: "paragraph", content: [{ type: "text", text, ...extra }], ...{} });
const doc = (...content: unknown[]) => ({ type: "doc", content });
const rejects = (json: unknown, message: RegExp) => expect(() => parseDoc(json)).toThrow(message);

describe("isSafeUrl", () => {
  describe("positive", () => {
    it.each([["https://example.com"], ["http://example.com/a?b=c#d"], ["mailto:team@example.com"], ["HTTPS://EXAMPLE.COM"]])(
      "accepts %s",
      (url) => {
        expect(isSafeUrl(url)).toBe(true);
      },
    );
  });

  describe("negative", () => {
    it.each([
      ["javascript:alert(1)"],
      ["JavaScript:alert(1)"],
      ["data:text/html,<script>1</script>"],
      ["vbscript:x"],
      ["file:///etc/passwd"],
      ["/relative/path"],
      ["example.com"],
      [""],
      [" https://example.com"],
      ["https://example.com "],
      ["http://"],
      [null],
      [undefined],
      [42],
    ])("rejects %j", (url) => {
      expect(isSafeUrl(url)).toBe(false);
    });
  });

  describe("edge cases", () => {
    it("is the same function as url.ts, so link and link-card checks cannot drift apart", () => {
      expect(isSafeUrl).toBe(isSafeUrlFromUrl);
    });

    it("accepts the maximum port and rejects just over it", () => {
      expect(isSafeUrl("https://e.com:65535")).toBe(true);
      expect(isSafeUrl("https://e.com:65536")).toBe(false);
    });

    it("accepts IDN and IPv6 hosts", () => {
      expect(isSafeUrl("https://münchen.de")).toBe(true);
      expect(isSafeUrl("http://[::1]/")).toBe(true);
    });
  });
});

describe("parseDoc", () => {
  describe("positive", () => {
    it("accepts a document with one empty paragraph", () => {
      expect(parseDoc(doc({ type: "paragraph" })).childCount).toBe(1);
    });

    it("accepts every block type with valid attributes", () => {
      const full = doc(
        { type: "heading", attrs: { id: "h", level: 3 }, content: [{ type: "text", text: "T" }] },
        { type: "orderedList", attrs: { start: 3 }, content: [{ type: "listItem", content: [p()] }] },
        { type: "todo", attrs: { checked: true }, content: [p(), { type: "bulletList", content: [{ type: "listItem", content: [p()] }] }] },
        { type: "callout", attrs: { icon: null }, content: [p()] },
        { type: "image", attrs: { attachmentId: "a1" } },
        { type: "file", attrs: { attachmentId: "a2", name: "f.pdf" } },
        { type: "pageLink", attrs: { pageId: "pg1" } },
        { type: "linkCard", attrs: { url: "https://example.com" } },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "see ", marks: [{ type: "link", attrs: { href: "mailto:a@b.co" } }] },
            { type: "mention", attrs: { kind: "page", targetId: "pg1" } },
            { type: "hardBreak" },
            { type: "mention", attrs: { kind: "date", targetId: "2026-11-22" } },
          ],
        },
      );
      expect(parseDoc(full).childCount).toBe(9);
    });

    it("allows many unassigned (null) ids", () => {
      expect(parseDoc(doc(p(), p(), p())).childCount).toBe(3);
    });

    it("accepts unique ids at any depth", () => {
      const nested = doc({ type: "quote", attrs: { id: "q" }, content: [{ ...p(), attrs: { id: "inner" } }] }, { ...p(), attrs: { id: "outer" } });
      expect(parseDoc(nested).childCount).toBe(2);
    });
  });

  describe("negative", () => {
    it.each([[null], [undefined], ["doc"], [[]], [7]])("rejects the non-object %j", (json) => {
      rejects(json, /must be a JSON object/);
    });

    it("rejects unknown node types and marks", () => {
      rejects(doc({ type: "whiteboard" }), /invalid document/);
      rejects(doc(p("x", { marks: [{ type: "highlight" }] })), /invalid document/);
    });

    it("rejects a document with no blocks and a non-doc top node", () => {
      rejects({ type: "doc", content: [] }, /invalid document/);
      rejects(p(), /top node must be doc/);
    });

    it("rejects invalid nesting", () => {
      rejects(doc({ type: "bulletList", content: [p()] }), /invalid document/);
    });

    it("rejects duplicate block ids, including across nesting", () => {
      rejects(doc({ ...p(), attrs: { id: "x" } }, { ...p(), attrs: { id: "x" } }), /duplicate block id "x"/);
      rejects(doc({ type: "quote", attrs: { id: "x" }, content: [{ ...p(), attrs: { id: "x" } }] }), /duplicate/);
    });

    it.each([[""], [5], [true]])("rejects the block id %j", (id) => {
      rejects(doc({ ...p(), attrs: { id } }), /id must be a non-blank string or null/);
    });

    it.each([[0], [4], ["2"], [null]])("rejects heading level %j", (level) => {
      rejects(doc({ type: "heading", attrs: { level } }), /level must be one of 1, 2, 3/);
    });

    it.each([[0], [-1], [1.5], ["2"]])("rejects ordered list start %j", (start) => {
      rejects(doc({ type: "orderedList", attrs: { start }, content: [{ type: "listItem", content: [p()] }] }), /start must be an integer from 1 to 1000000/);
    });

    it("rejects a non-boolean todo state", () => {
      rejects(doc({ type: "todo", attrs: { checked: "yes" }, content: [p()] }), /checked must be a boolean/);
    });

    it("rejects missing or empty references", () => {
      rejects(doc({ type: "image", attrs: { attachmentId: "" } }), /attachmentId is required/);
      rejects(doc({ type: "file", attrs: { attachmentId: 3, name: "f" } }), /attachmentId is required/);
      rejects(doc({ type: "file", attrs: { attachmentId: "a", name: "" } }), /name is required/);
      rejects(doc({ type: "pageLink", attrs: { pageId: "" } }), /pageId is required/);
    });

    it("rejects whitespace-only references, which other systems would try to resolve", () => {
      rejects(doc({ type: "image", attrs: { attachmentId: "   " } }), /attachmentId is required/);
      rejects(doc({ type: "file", attrs: { attachmentId: "a", name: "\t" } }), /name is required/);
      rejects(doc({ type: "pageLink", attrs: { pageId: " " } }), /pageId is required/);
    });

    it("rejects marks on mentions and hard breaks, which can't be stored in Yjs", () => {
      const para = (inline: Record<string, unknown>) => doc({ type: "paragraph", content: [inline] });
      rejects(para({ type: "mention", attrs: { kind: "page", targetId: "p" }, marks: [{ type: "italic" }] }), /marks aren't allowed on mention/);
      rejects(para({ type: "hardBreak", marks: [{ type: "bold" }] }), /marks aren't allowed on hardBreak/);
    });

    it("rejects nodes whose attrs object is omitted entirely (ProseMirror fills nulls)", () => {
      rejects(doc({ type: "image" }), /attachmentId is required/);
      rejects(doc({ type: "file" }), /attachmentId is required/);
      rejects(doc({ type: "pageLink" }), /pageId is required/);
      rejects(doc({ type: "linkCard" }), /url must be/);
      rejects(doc({ type: "paragraph", content: [{ type: "mention" }] }), /kind must be one of/);
      rejects(doc(p("x", { marks: [{ type: "link" }] })), /link href must be/);
    });

    it("rejects unsafe link-card URLs and link hrefs", () => {
      rejects(doc({ type: "linkCard", attrs: { url: "javascript:alert(1)" } }), /url must be/);
      rejects(doc(p("x", { marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }] })), /link href must be/);
      rejects(doc(p("x", { marks: [{ type: "link", attrs: { href: "data:text/html,x" } }] })), /link href must be/);
    });

    it("rejects bad mentions", () => {
      const mention = (attrs: Record<string, unknown>) => doc({ type: "paragraph", content: [{ type: "mention", attrs }] });
      rejects(mention({ kind: "team", targetId: "t" }), /kind must be one of user, page, date/);
      rejects(mention({ kind: "user", targetId: "" }), /targetId is required/);
    });

    it("reports the path of the bad node", () => {
      try {
        parseDoc(doc(p(), { type: "quote", content: [p(), { type: "heading", attrs: { level: 9 } }] }));
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(DocumentError);
        expect((error as Error).message).toBe("doc/1/1 (heading): level must be one of 1, 2, 3");
        expect((error as Error).name).toBe("DocumentError");
      }
    });
  });

  describe("edge cases", () => {
    const withId = (id: unknown, text = "x") => ({ ...p(text), attrs: { id } });
    const mention = (kind: string, targetId: string) => ({ type: "mention", attrs: { kind, targetId } });

    it("accepts heading levels 1 and 3 exactly (the boundaries) and defaults a missing level to 1", () => {
      expect(parseDoc(doc({ type: "heading", attrs: { level: 1 } })).firstChild?.attrs["level"]).toBe(1);
      expect(parseDoc(doc({ type: "heading", attrs: { level: 3 } })).firstChild?.attrs["level"]).toBe(3);
      expect(parseDoc(doc({ type: "heading" })).firstChild?.attrs["level"]).toBe(1);
      expect(parseDoc(doc({ type: "heading", attrs: {} })).firstChild?.attrs["level"]).toBe(1);
    });

    it("rejects heading levels just outside the range and non-integer levels near it", () => {
      rejects(doc({ type: "heading", attrs: { level: 3.5 } }), /level must be one of 1, 2, 3/);
      rejects(doc({ type: "heading", attrs: { level: 0.999 } }), /level must be one of 1, 2, 3/);
    });

    it("accepts ordered list start 1 and 1,000,000 (the boundaries) and rejects just over, huge and infinite starts", () => {
      const ol = (start: number) => doc({ type: "orderedList", attrs: { start }, content: [{ type: "listItem", content: [p()] }] });
      expect(parseDoc(ol(1)).firstChild?.attrs["start"]).toBe(1);
      expect(parseDoc(ol(1_000_000)).firstChild?.attrs["start"]).toBe(1_000_000);
      for (const start of [1_000_001, Number.MAX_SAFE_INTEGER, 1e300, Number.POSITIVE_INFINITY]) {
        rejects(ol(start), /start must be an integer from 1 to 1000000/);
      }
    });

    it.each([["   "], ["\t\n"], ["\u00a0"], ["\u3000"]])("rejects the whitespace-only block id %j", (id) => {
      rejects(doc(withId(id)), /doc\/0 \(paragraph\): id must be a non-blank string or null/);
    });

    it("accepts ids with surrounding whitespace as long as they are not only whitespace", () => {
      expect(parseDoc(doc(withId(" a "))).firstChild?.attrs["id"]).toBe(" a ");
    });

    it("treats ids that differ only by case, trailing space or Unicode normalization as distinct", () => {
      expect(parseDoc(doc(withId("a"), withId("A"), withId("a "))).childCount).toBe(3);
      // "é" precomposed (NFC) and "e" + combining acute (NFD) are different strings.
      expect(parseDoc(doc(withId("\u00e9"), withId("e\u0301"))).childCount).toBe(2);
    });

    it("allows null ids alongside a real id, and still catches a duplicate among nulls", () => {
      expect(parseDoc(doc(withId(null), withId("a"), withId(null))).childCount).toBe(3);
      rejects(doc(withId(null), withId("a"), withId(null), withId("a")), /doc\/3 \(paragraph\): duplicate block id "a"/);
    });

    it("catches a duplicate id between a table and a paragraph inside one of its cells", () => {
      const table = {
        type: "table",
        attrs: { id: "t" },
        content: [{ type: "tableRow", content: [{ type: "tableCell", content: [withId("t")] }] }],
      };
      rejects(doc(table), /^doc\/0\/0\/0\/0 \(paragraph\): duplicate block id "t"$/);
    });

    it("catches a duplicate id between a list and its own list item", () => {
      rejects(
        doc({ type: "bulletList", attrs: { id: "z" }, content: [{ type: "listItem", attrs: { id: "z" }, content: [p()] }] }),
        /doc\/0\/0 \(listItem\): duplicate block id "z"/,
      );
    });

    it("accepts a 100,000-character id", () => {
      expect(parseDoc(doc(withId("x".repeat(100_000)))).firstChild?.attrs["id"]).toHaveLength(100_000);
    });

    it("keeps emoji, surrogate pairs, ZWJ sequences and RTL text exactly", () => {
      const text = "👨‍👩‍👧 𝔘𝔫𝔦 שלום مرحبا \u200f";
      const back = parseDoc(doc(p(text)));
      expect(back.textContent).toBe(text);
      expect(back.firstChild?.content.size).toBe(text.length);
    });

    it.each([["a\ud83db"], ["\ud83d"], ["end\ud83d"], ["\ude00start"], ["\ude00\ud83d"]])(
      "rejects text with a lone or reversed surrogate %j",
      (text) => {
        rejects(doc(p(text)), /doc\/0\/0 \(text\): text must be well-formed UTF-16/);
      },
    );

    it("keeps whitespace-only text but rejects an empty text node", () => {
      expect(parseDoc(doc(p("   "))).textContent).toBe("   ");
      rejects(doc(p("")), /Empty text nodes are not allowed/);
    });

    it("accepts a 1,000,000-character text node", () => {
      expect(parseDoc(doc(p("y".repeat(1_000_000)))).textContent).toHaveLength(1_000_000);
    });

    /** Wrap `inner` in `levels` quotes. */
    const nest = (levels: number, inner: unknown): unknown => {
      let node = inner;
      for (let i = 0; i < levels; i++) node = { type: "quote", content: [node] };
      return node;
    };

    it("accepts nodes exactly 100 levels below the doc and rejects 101 (text nodes count as a level)", () => {
      // 99 quotes + an empty paragraph: the paragraph is at depth 100.
      let depth = 0;
      for (let n = parseDoc(doc(nest(99, { type: "paragraph" }))).firstChild; n?.type.name === "quote"; n = n.firstChild) depth++;
      expect(depth).toBe(99);
      rejects(doc(nest(100, { type: "paragraph" })), /^document nesting deeper than 100 levels$/);
      // 98 quotes + paragraph + text: the text is at depth 100.
      expect(parseDoc(doc(nest(98, p()))).textContent).toBe("x");
      rejects(doc(nest(99, p())), /nesting deeper than 100/);
    });

    it("reports the full path of a bad node at the deepest allowed level", () => {
      rejects(doc(nest(99, { type: "heading", attrs: { level: 7 } })), new RegExp(`^doc${"/0".repeat(100)} \\(heading\\): level must be one of 1, 2, 3$`));
    });

    it("rejects 20,000 levels of nesting cleanly, before ProseMirror recurses (no stack overflow)", () => {
      const deep = doc(nest(20_000, p()));
      expect(() => parseDoc(deep)).toThrow(DocumentError);
      rejects(deep, /^document nesting deeper than 100 levels$/);
    });

    it("measures depth only through content arrays: null entries and non-array content reach the schema check", () => {
      rejects({ type: "doc", content: [null] }, /invalid document/);
      rejects({ type: "doc", content: "nope" }, /invalid document/);
    });

    it("accepts mentions at the very start and very end of a paragraph, and a paragraph of only a mention", () => {
      const para = parseDoc(
        doc({ type: "paragraph", content: [mention("user", "u"), { type: "text", text: "mid" }, mention("page", "p")] }),
      ).firstChild;
      expect(para?.childCount).toBe(3);
      expect(para?.firstChild?.type.name).toBe("mention");
      expect(para?.lastChild?.type.name).toBe("mention");
      const only = parseDoc(doc({ type: "paragraph", content: [mention("date", "2026-11-22")] }));
      expect(only.textContent).toBe("");
      expect(only.firstChild?.childCount).toBe(1);
    });

    it("matches mention kinds case-sensitively", () => {
      rejects(doc({ type: "paragraph", content: [mention("USER", "u")] }), /doc\/0\/0 \(mention\): kind must be one of/);
    });

    it.each([[" "], ["\t"], ["\u2003"]])("rejects the whitespace-only mention target %j", (targetId) => {
      rejects(doc({ type: "paragraph", content: [mention("user", targetId)] }), /doc\/0\/0 \(mention\): targetId is required/);
    });

    it("rejects duplicate marks and two links on the same text", () => {
      rejects(doc(p("x", { marks: [{ type: "bold" }, { type: "bold" }] })), /Invalid collection of marks/);
      rejects(
        doc(p("x", { marks: [{ type: "link", attrs: { href: "https://a.com" } }, { type: "link", attrs: { href: "https://b.com" } }] })),
        /Invalid collection of marks/,
      );
    });

    it("checks link marks on mentions and hard breaks, not only on text", () => {
      const bad = [{ type: "link", attrs: { href: "javascript:x" } }];
      rejects(doc({ type: "paragraph", content: [{ ...mention("user", "u"), marks: bad }] }), /doc\/0\/0 \(mention\): link href/);
      rejects(doc({ type: "paragraph", content: [{ type: "hardBreak", marks: bad }] }), /doc\/0\/0 \(hardBreak\): link href/);
    });

    it("drops unknown attributes silently rather than storing them", () => {
      expect(parseDoc(doc({ ...p(), attrs: { id: "q", foo: 1 } })).firstChild?.attrs).toEqual({ id: "q" });
    });

    it("rejects a node with no type and a doc with null or missing content", () => {
      rejects({ content: [p()] }, /invalid document: Unknown node type: undefined/);
      rejects({ type: "doc", content: null }, /invalid document/);
      rejects({ type: "doc" }, /invalid document/);
    });

    it("accepts optional attributes at their boundaries: 0, null and empty strings", () => {
      const first = (json: unknown) => parseDoc(doc(json)).firstChild?.attrs;
      expect(first({ type: "image", attrs: { attachmentId: "a", width: 0 } })?.["width"]).toBe(0);
      expect(first({ type: "image", attrs: { attachmentId: "a", width: null } })?.["width"]).toBeNull();
      expect(first({ type: "file", attrs: { attachmentId: "a", name: "n", size: 0 } })?.["size"]).toBe(0);
      expect(first({ type: "file", attrs: { attachmentId: "a", name: "n", size: Number.MAX_SAFE_INTEGER } })?.["size"]).toBe(Number.MAX_SAFE_INTEGER);
      expect(first({ type: "callout", attrs: { icon: "" }, content: [p()] })?.["icon"]).toBe("");
      expect(first({ type: "code", attrs: { language: null } })?.["language"]).toBeNull();
      expect(first({ type: "linkCard", attrs: { url: "https://e.com", title: "" } })?.["title"]).toBe("");
    });

    it.each([
      [{ type: "image", attrs: { attachmentId: "a", width: -1 } }, /width must be null or a non-negative integer/],
      [{ type: "image", attrs: { attachmentId: "a", width: 1.5 } }, /width must be null or a non-negative integer/],
      [{ type: "image", attrs: { attachmentId: "a", width: "wide" } }, /width must be null or a non-negative integer/],
      [{ type: "image", attrs: { attachmentId: "a", width: Number.NaN } }, /width must be null or a non-negative integer/],
      [{ type: "file", attrs: { attachmentId: "a", name: "n", size: -1 } }, /size must be null or a non-negative integer/],
      [{ type: "file", attrs: { attachmentId: "a", name: "n", size: 2 ** 53 } }, /size must be null or a non-negative integer/],
      [{ type: "file", attrs: { attachmentId: "a", name: "n", size: "10" } }, /size must be null or a non-negative integer/],
      [{ type: "callout", attrs: { icon: { x: 1 } }, content: [p()] }, /icon must be null or a string/],
      [{ type: "code", attrs: { language: 42 } }, /language must be null or a string/],
      [{ type: "linkCard", attrs: { url: "https://e.com", title: 5 } }, /title must be null or a string/],
    ])("rejects the wrongly typed optional attribute in %j", (json, message) => {
      rejects(doc(json), message);
    });

    it.each([["yes"], [1], [null]])("rejects table-cell header %j (must be a boolean)", (header) => {
      const table = { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { header }, content: [p()] }] }] };
      rejects(doc(table), /doc\/0\/0\/0 \(tableCell\): header must be a boolean/);
    });

    it.each([["middle"], ["LEFT"], [1], [""]])("rejects table-cell align %j", (align) => {
      const table = { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { align }, content: [p()] }] }] };
      rejects(doc(table), /doc\/0\/0\/0 \(tableCell\): align must be null, left, center or right/);
    });

    it.each([["left"], ["center"], ["right"], [null]])("accepts table-cell align %j", (align) => {
      const table = { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { align }, content: [p()] }] }] };
      expect(parseDoc(doc(table)).firstChild?.firstChild?.firstChild?.attrs["align"]).toBe(align);
    });

    it("accepts a one-cell table and a rectangular 3 x 2 table", () => {
      const cell = { type: "tableCell", content: [p()] };
      const row = (n: number) => ({ type: "tableRow", content: Array.from({ length: n }, () => cell) });
      expect(parseDoc(doc({ type: "table", content: [row(1)] })).firstChild?.childCount).toBe(1);
      expect(parseDoc(doc({ type: "table", content: [row(3), row(3)] })).firstChild?.firstChild?.childCount).toBe(3);
    });

    it("takes ragged tables only when asked to, as a device does until the page service has mended one, and nothing else", () => {
      const cells = (ids: string[]) => ({ type: "tableRow", content: ids.map((id) => ({ type: "tableCell", content: [{ type: "paragraph", attrs: { id } }] })) });
      const ragged = (id: string) => doc({ type: "table", content: [cells(["a"]), cells(["b", id])] });
      expect(() => parseDoc(ragged("c"), { unevenTables: false })).toThrow(/same width/);
      expect(parseDoc(ragged("c"), { unevenTables: true }).firstChild!.childCount).toBe(2);
      expect(() => parseDoc(ragged("a"), { unevenTables: true })).toThrow(/duplicate block id/);
      expect(() => parseDoc(doc({ type: "table", content: [cells([])] }), { unevenTables: true })).toThrow(DocumentError);
    });

    it("rejects ragged tables, whether a later row is wider or narrower", () => {
      const cell = { type: "tableCell", content: [p()] };
      const row = (n: number) => ({ type: "tableRow", content: Array.from({ length: n }, () => cell) });
      rejects(doc({ type: "table", content: [row(1), row(2)] }), /^doc\/0 \(table\): row 1 has 2 cells, expected 1 \(rows must be the same width\)$/);
      rejects(doc({ type: "table", content: [row(3), row(3), row(2)] }), /row 2 has 2 cells, expected 3/);
    });

    it("leaves no state behind after a failure: ids seen by a rejected call are not remembered", () => {
      rejects(doc(withId("k"), { type: "heading", attrs: { level: 9 } }), /level must be one of/);
      expect(parseDoc(doc(withId("k"))).childCount).toBe(1);
      expect(parseDoc(doc(withId("k"))).childCount).toBe(1);
    });

    it("does not mutate the input JSON", () => {
      const json = doc({ type: "heading", attrs: { id: "h" } }, p("x"));
      const copy = structuredClone(json);
      parseDoc(json);
      expect(json).toEqual(copy);
    });
  });
});
