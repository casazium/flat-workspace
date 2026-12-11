import { parseDoc } from "@workspace/editor";
import { unified } from "unified";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { describe, expect, it, vi } from "vitest";
import { Alias } from "yaml";
import { DocBuilder, safeHref, type LinkTarget } from "./build.ts";
import { blockInlines, listBlocks, textOf } from "./ir.ts";
const blockLines = (b: Block) => blockInlines(b).map(textOf);
import { LIMITS } from "./limits.ts";
import { readFrontMatter } from "./readers/frontmatter.ts";
import { countingAdapter, readHtml } from "./readers/html.ts";
import { preCheckMarkdown, readMarkdown } from "./readers/markdown.ts";
import { Reporter } from "./report.ts";
import { buildPage } from "./testing.ts";
import { ReaderLimit, type Block, type ProseMirrorJson } from "./types.ts";

const md = (s: string) => readMarkdown(s, "p.md");
const html = (s: string) => readHtml(s, "p.html");
const docOf = (file: ReturnType<typeof md>) => {
  const report = new Reporter(file.path);
  report.merge(file.report);
  const doc = buildPage(file, report);
  parseDoc(doc);
  return { doc, items: report.toItems() };
};
const types = (doc: ProseMirrorJson) => (doc.content ?? []).map((n) => n.type);
const flat = (doc: ProseMirrorJson): string => (doc.text ?? "") + (doc.content ?? []).map(flat).join("|");
const front = (raw: string) => {
  const report = new Reporter("f");
  return { result: readFrontMatter(raw, report), items: report.toItems() };
};
const props = (raw: string) => {
  const { result } = front(raw);
  if (result.kind !== "properties") throw new Error(result.kind);
  return result.properties;
};

/** A builder where page.md and file.pdf exist, for restricted-context checks. */
function buildWith(blocks: Block[]) {
  const report = new Reporter("p.md");
  const resolve = (href: string): LinkTarget => {
    if (href === "page.md") return { kind: "page", id: "page_1", title: "Page", fragment: null };
    if (href === "file.pdf") return { kind: "attachment", id: "att_1", name: "file.pdf", size: 3, path: "file.pdf", fragment: null };
    if (href === "pic.png") return { kind: "attachment", id: "att_2", name: "pic.png", size: 3, path: "pic.png", fragment: null };
    const safe = safeHref(href);
    return safe ? { kind: "external", href: safe } : { kind: "unresolved", target: href };
  };
  const doc = new DocBuilder({ pageId: "t", resolve, report }).build(blocks);
  parseDoc(doc);
  return { doc, items: report.toItems() };
}
const t = (text: string) => ({ k: "text" as const, text, marks: [] });
const para = (...children: Parameters<typeof Array.prototype.push>): Block => ({ k: "paragraph", children });

describe("readers and builder", () => {
  describe("positive", () => {
    it("accounts for every Markdown node: the report's census equals the parsed tree", () => {
      const source = "# T\n\nA **b** _i_ ~~s~~ `c` [l](https://e.com) ![a](x.png)  \nnext\n\n> q\n\n- a\n- [x] b\n\n1. c\n\n```js\nx\n```\n\n---\n\n| h |\n|---|\n| d |\n\n<div>x</div>\n\nn[^1]\n\n[^1]: f\n\n[d]: https://e.com\n";
      const tree = unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter, ["yaml"]).parse(source);
      const census = new Map<string, number>();
      const walk = (n: { type: string; children?: unknown[] }) => {
        census.set(n.type, (census.get(n.type) ?? 0) + 1);
        (n.children ?? []).forEach((c) => walk(c as { type: string }));
      };
      walk(tree);
      census.delete("root");
      const { items } = docOf(md(source));
      const reported = new Map<string, number>();
      for (const i of items) reported.set(i.construct, (reported.get(i.construct) ?? 0) + i.count);
      for (const [type, count] of census) expect(reported.get(type), type).toBe(count);
    });

    it("keeps front matter types only when they survive", () => {
      const p = props("zip: 01234\nversion: 1.10\nbig: 12345678901234567890\nn: 7\nr: 0.5\nb: true\nz: null\ninf: .inf\nnan: .nan\nhex: 0x10\nlist: [1, 01]\nmap: { a: 1 }\ns: \"q\"");
      expect(p["zip"]).toEqual({ value: "01234", raw: "01234" });
      expect(p["version"]!.value).toBe("1.10");
      expect(p["big"]!.value).toBe("12345678901234567890");
      expect(p["n"]!.value).toBe(7);
      expect(p["r"]!.value).toBe(0.5);
      expect(p["b"]!.value).toBe(true);
      expect(p["z"]!.value).toBeNull();
      expect(p["inf"]!.value).toBe(".inf");
      expect(p["nan"]!.value).toBe(".nan");
      expect(p["hex"]!.value).toBe("0x10");
      expect(p["list"]!.value).toEqual([1, "01"]);
      expect(JSON.parse(JSON.stringify(p["map"]!.value))).toEqual({ a: 1 });
      expect(p["s"]!.value).toBe("q");
    });

    it("resolves YAML aliases", () => {
      expect(JSON.parse(JSON.stringify(props("a: &x {k: 1}\nb: *x")["b"]!.value))).toEqual({ k: 1 });
    });

    it("takes the title from front matter, then a first heading, then the file name", () => {
      expect(md("---\ntitle: Y\n---\n# H\n").title).toBe("Y");
      expect(md("# H *x*\n").title).toBe("H x");
      expect(md("para\n\n# H\n").title).toBe("p");
      expect(md("---\ntitle: 5\n---\n# H\n").title).toBe("H");
      expect(html("<h1>  A  b </h1>").title).toBe("A b");
      expect(html("<title> T </title><h1>A</h1>").title).toBe("T");
      expect(html("<p>x</p>").title).toBe("p");
    });

    it("maps every HTML block and mark", () => {
      const { doc } = docOf(html("<h1>a</h1><h2>b</h2><h3>c</h3><p>d</p><ul><li>e</li></ul><ol start=2><li>f</li></ol><blockquote>g</blockquote><pre>h</pre><hr><table><tr><td>i</td></tr></table><details><summary>j</summary>k</details><aside>l</aside>"));
      expect(types(doc)).toEqual(["heading", "heading", "heading", "paragraph", "bulletList", "orderedList", "quote", "code", "divider", "table", "toggle", "callout"]);
    });

    it("collapses HTML whitespace but keeps it in pre", () => {
      expect(flat(docOf(html("<p>  a \n\t b  <b> c </b> d  </p>")).doc)).toContain("a b ");
      expect(flat(docOf(html("<pre>  a\n   b</pre>")).doc)).toContain("  a\n   b");
      expect(flat(docOf(html("<pre>a<br>b<span>c</span></pre>")).doc)).toContain("a\nbc");
    });

    it("reads a code language from the code element's class", () => {
      const { doc } = docOf(html('<pre><code class="hljs language-rust">x</code></pre><pre><code class="lang-go">y</code></pre>'));
      expect(doc.content!.map((n) => n.attrs?.["language"])).toEqual(["rust", "go"]);
    });
  });

  describe("negative", () => {
    it.each([
      ["javascript:", '<a href="javascript:alert(1)">x</a>'],
      ["mixed case", '<a href="JaVaScRiPt:alert(1)">x</a>'],
      ["entity encoded", '<a href="&#106;avascript:alert(1)">x</a>'],
      ["embedded tab", '<a href="java&#9;script:alert(1)">x</a>'],
      ["leading space", '<a href="  javascript:alert(1)">x</a>'],
      ["data:", '<a href="data:text/html,<script>1</script>">x</a>'],
      ["vbscript:", '<a href="vbscript:x">x</a>'],
      ["credentials", '<a href="https://u:p@evil.example">x</a>'],
      ["backslash", '<a href="https:\\\\evil.example">x</a>'],
      ["protocol-relative", '<a href="//evil.example">x</a>'],
    ])("never emits a %s link", (_n, source) => {
      const { doc } = docOf(html(source));
      expect(JSON.stringify(doc)).not.toContain('"type":"link"');
      expect(flat(doc)).toContain("x");
    });

    it("drops executable elements and reports each", () => {
      for (const tag of ["script", "style", "iframe", "object", "svg", "canvas", "template"]) {
        const { doc, items } = docOf(html(`<p>keep</p><${tag}>payload</${tag}>`));
        expect(flat(doc)).not.toContain("payload");
        expect(items.find((i) => i.construct === tag)?.outcome).toBe("skipped");
      }
    });

    it("reports a void embed, and keeps the real text after it", () => {
      const { doc, items } = docOf(html('<embed src="x.swf">after'));
      expect(items.find((i) => i.construct === "embed")?.outcome).toBe("skipped");
      expect(flat(doc)).toContain("after");
      expect(JSON.stringify(doc)).not.toContain("x.swf");
    });

    it("carries no event handler or srcdoc into the output", () => {
      const { doc } = docOf(html('<p onclick="evil()" onmouseover=x>t</p><iframe srcdoc="<script>evil()</script>"></iframe><img src=x onerror="evil()">'));
      expect(JSON.stringify(doc)).not.toContain("evil");
    });

    it("reads Markdown raw HTML as the HTML reader does: a script is dropped and reported, no handler is kept", () => {
      const { doc, items } = docOf(md('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\nan <img src="https://e.com/a.png" onerror=alert(2)> inline\n'));
      expect(JSON.stringify(doc)).not.toContain("alert");
      expect(items.find((i) => i.construct === "script")).toMatchObject({ outcome: "skipped", code: "element-dropped" });
      expect(items.filter((i) => i.construct === "html" && i.outcome === "approximate").map((i) => i.code)).toContain("raw-html-changed");
      expect(types(doc)).toContain("image");
    });

    it("numbers a footnote defined twice once, and reports the second definition", () => {
      const { doc, items } = docOf(md("A[^a].\n\n[^a]: one\n\n[^a]: two\n"));
      expect(flat(doc)).toContain("A[1].");
      expect(flat(doc)).toContain("one");
      expect(items.find((i) => i.construct === "footnoteDefinition" && i.outcome === "approximate")?.code).toBe("definition-repeated");
    });

    it("keeps a quote whose marker has text after it on the same line, or names an unknown kind, as a quote", () => {
      expect(types(docOf(md("> [!NOTE] same line\n")).doc)).toEqual(["quote"]);
      expect(types(docOf(md("> [!NOTES]\n> x\n")).doc)).toEqual(["quote"]);
      expect(types(docOf(md("> **[!NOTE]**\n> x\n")).doc)).toEqual(["quote"]);
    });

    it("reads a container nested in one of its own kind, and Markdown between, into the outer one", () => {
      const { doc } = docOf(md("<details>\n\nouter\n\n<details>\n\ninner\n\n</details>\n\n</details>\n\nafter\n"));
      expect(types(doc)).toEqual(["toggle", "paragraph"]);
      expect(types(doc.content![0]!)).toEqual(["paragraph", "paragraph", "toggle"]);
      expect(flat(doc.content![0]!.content![2]!)).toContain("inner");
      expect(JSON.stringify(doc)).not.toContain("</details>");
    });

    it("leaves a container closed on its own line alone, even with a stray closing tag later", () => {
      const { doc } = docOf(md("<details><summary>A</summary>in</details>\n\nbetween\n\n</details>\n"));
      expect(types(doc)).toEqual(["toggle", "paragraph"]);
      expect(flat(doc.content![1]!)).toContain("between");
    });

    it("drops a hard line break right after an alert's marker", () => {
      const { doc } = docOf(md("> [!NOTE]\\\n> text\n"));
      expect(types(doc)).toEqual(["callout"]);
      expect(doc.content![0]!.content![0]!.content![0]).toEqual({ type: "text", text: "text" });
    });

    it("reads <br/> as a line break and an <img> with no source as text", () => {
      expect(JSON.stringify(docOf(md("a<br/>b\n")).doc)).toContain("hardBreak");
      const { doc, items } = docOf(md('a <img alt="no source"> b\n'));
      expect(flat(doc)).toContain('<img alt="no source">');
      expect(items.find((i) => i.construct === "html")?.code).toBe("raw-html");
    });

    it("keeps inline HTML it can't pair or read as text, and an unclosed container as its own block", () => {
      const { doc, items } = docOf(md("a <b>never closed and <sup>2</sup>\n\n<details>\n\nno end\n"));
      expect(flat(doc)).toContain("<b>never closed");
      expect(flat(doc)).toContain("<sup>2</sup>");
      expect(items.filter((i) => i.construct === "html" && i.code === "raw-html").reduce((n, i) => n + i.count, 0)).toBe(3);
      expect(types(doc)).toEqual(["paragraph", "toggle", "paragraph"]);
    });

    it("refuses Markdown that would overflow or go quadratic, before parsing", () => {
      expect(() => preCheckMarkdown(">".repeat(LIMITS.containerDepth + 1))).toThrow(ReaderLimit);
      expect(() => preCheckMarkdown("- ".repeat(LIMITS.containerDepth + 1))).toThrow(ReaderLimit);
      expect(() => preCheckMarkdown("*a".repeat(LIMITS.inlineDelimiters + 1))).toThrow(ReaderLimit);
      expect(() => preCheckMarkdown("[".repeat(LIMITS.inlineDelimiters + 1))).toThrow(ReaderLimit);
    });

    it("counts delimiters per block, so a long document of normal paragraphs passes", () => {
      expect(() => preCheckMarkdown("*a* _b_ [c]\n\n".repeat(LIMITS.markdownBlocks))).not.toThrow();
      expect(() => preCheckMarkdown("*a* _b_ [c]\n\n".repeat(LIMITS.markdownBlocks + 1))).toThrow(/too many blocks/);
      expect(() => preCheckMarkdown(`${">".repeat(LIMITS.containerDepth)} x\n`)).not.toThrow();
    });

    it("aborts HTML past the element budget", () => {
      const adapter = countingAdapter(2);
      adapter.createElement("a", "ns" as never, []);
      adapter.createElement("b", "ns" as never, []);
      expect(() => adapter.createElement("c", "ns" as never, [])).toThrow(ReaderLimit);
    });

    it("refuses framesets, which silently discard text", () => {
      expect(() => html("<frameset><frame></frameset>after")).toThrow(ReaderLimit);
    });

    it("keeps invalid YAML in the page, as code", () => {
      const { doc, items } = docOf(md("---\na: [b\n---\nz\n"));
      expect(doc.content![0]).toMatchObject({ type: "code", attrs: { language: "yaml" } });
      expect(items.find((i) => i.construct === "yaml")?.outcome).toBe("approximate");
    });

    it("refuses duplicate and colliding YAML keys", () => {
      expect(front("a: 1\na: 2").result.kind).toBe("invalid");
      const { result, items } = front('1: a\n"1": b');
      expect(result.kind === "invalid" || items.some((i) => i.construct === "yaml-key")).toBe(true);
      const nested = front('m:\n  1: a\n  "1": b');
      expect(nested.result.kind === "invalid" || nested.items.some((i) => i.construct === "yaml-key")).toBe(true);
    });

    it("blocks YAML alias bombs and over-deep front matter", () => {
      const lines = ['a: &a ["x","x","x","x","x","x","x","x","x"]'];
      for (let i = 0; i < 12; i++) {
        const prev = String.fromCharCode(97 + i);
        const next = String.fromCharCode(98 + i);
        lines.push(`${next}: &${next} [${Array(9).fill(`*${prev}`).join(",")}]`);
      }
      expect(front(lines.join("\n")).result.kind).toBe("invalid");
      expect(front(`d: ${"[".repeat(100)}1${"]".repeat(100)}`).result.kind).toBe("invalid");
    });

    it("resolves each alias once, however many times a bomb repeats it", () => {
      // The yaml library walks the whole document per resolve, so resolving on every repeat made the guard itself slow.
      const lines = ['a: &a ["x","x","x","x","x","x","x","x","x"]'];
      for (let i = 0; i < 12; i++) lines.push(`${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [${Array(9).fill(`*${String.fromCharCode(97 + i)}`).join(",")}]`);
      const resolve = vi.spyOn(Alias.prototype, "resolve");
      try {
        expect(front(lines.join("\n")).result.kind).toBe("invalid");
        // 12 lines of 9 aliases each: 108 alias nodes in the source.
        expect(resolve.mock.calls.length).toBeGreaterThan(0);
        expect(resolve.mock.calls.length).toBeLessThanOrEqual(108);
      } finally {
        resolve.mockRestore();
      }
    });

    it("never pollutes prototypes from front matter", () => {
      const p = props('__proto__: {polluted: true}\nconstructor: x\nm:\n  __proto__: {polluted: true}');
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
      expect(Object.getPrototypeOf(p)).toBeNull();
      expect(Object.hasOwn(p, "__proto__")).toBe(true);
    });

    it("keeps custom tags and non-scalar keys visible in the report", () => {
      const tag = front("a: !!binary aGVsbG8=\nb: !custom x");
      expect(tag.items.some((i) => i.construct === "yaml-tag")).toBe(true);
      if (tag.result.kind === "properties") expect(tag.result.properties["a"]!.value).toBe("aGVsbG8=");
      const key = front("? [a, b]\n: 1\nm:\n  ? [c]\n  : 2");
      expect(key.items.filter((i) => i.construct === "yaml-key")[0]!.count).toBe(2);
    });

    it("sanitizes NUL and lone surrogates arriving through YAML escapes", () => {
      const p = props('a: "x\\0y"\nb: "\\uD800"');
      expect(p["a"]!.value).toBe("x\uFFFDy");
      expect(p["b"]!.value).toBe("\uFFFD");
    });
  });

  describe("edge cases", () => {
    it.each([
      ["list start 0", "0. a\n", "orderedList"],
      ["list start past the cap", "123456789. a\n", "orderedList"],
      ["a link first in an item", "- [x](https://e.com)\n", "bulletList"],
      ["an image first in an item", "- ![a](x.png)\n", "bulletList"],
      ["bold across a hard break", "**a  \nb**\n", "paragraph"],
      ["nested identical marks", "**a **b** c**\n", "paragraph"],
      ["an empty link", "[](https://e.com)\n", "paragraph"],
      ["an empty image", "![](https://e.com/a.png)\n", "image"],
      ["an empty image with a mailto address", "![](mailto:a@e.com)\n", "paragraph"],
      ["an empty heading", "#\n", "heading"],
      ["an empty quote", ">\n", "quote"],
      ["an empty code block", "```\n```\n", "code"],
      ["an empty list item", "-\n", "bulletList"],
      ["an image in a heading", "# a ![b](x.png)\n", "heading"],
      ["an image in a table", "| a |\n|---|\n| ![b](x.png) |\n", "table"],
    ])("builds a valid document for %s", (_n, source, first) => {
      expect(docOf(md(source)).doc.content![0]!.type).toBe(first);
    });

    it("clamps list numbering and reports it", () => {
      const low = docOf(md("0. a\n"));
      expect(low.doc.content![0]!.attrs!["start"]).toBe(1);
      expect(low.items.find((i) => i.reason?.includes("numbering"))).toBeDefined();
      expect(docOf(md("123456789. a\n")).doc.content![0]!.attrs!["start"]).toBe(1_000_000);
    });

    it.each([
      ["a list", { k: "list", ordered: false, start: 1, items: [[para(t("x"))]] }],
      ["a quote", { k: "quote", children: [para(t("x"))] }],
      ["a code block", { k: "code", language: null, text: "x\ny" }],
      ["a heading", { k: "heading", level: 1, children: [t("x")] }],
      ["a todo", { k: "todo", checked: true, children: [para(t("x"))] }],
      ["a toggle", { k: "toggle", children: [para(t("x"))] }],
      ["a callout", { k: "callout", children: [para(t("x"))] }],
      ["a nested table", { k: "table", rows: [[{ header: false, blocks: [para(t("x"))] }]] }],
      ["a divider", { k: "divider" }],
    ] as [string, Block][])("flattens %s inside a table cell", (_n, inner) => {
      const { doc, items } = buildWith([{ k: "table", rows: [[{ header: true, blocks: [inner] }]] }]);
      const cell = doc.content![0]!.content![0]!.content![0]!;
      expect(cell.content!.every((n) => n.type === "paragraph")).toBe(true);
      expect(items.some((i) => i.construct === "table-cell-content")).toBe(true);
    });

    it("turns images, page links and files in a cell into text or mentions", () => {
      const link = (href: string) => ({ k: "text" as const, text: "L", marks: [], link: { href, title: null } });
      const cells = [{ k: "image", src: "pic.png", alt: "A", title: null }, link("page.md"), link("file.pdf")].map((c) => ({ header: false, blocks: [para(c)] }));
      const { doc } = buildWith([{ k: "table", rows: [cells as never] }]);
      const text = JSON.stringify(doc);
      expect(text).toContain("[image: A] (pic.png)");
      expect(text).toContain('"type":"mention"');
      expect(text).toContain("L (file.pdf)");
      expect(text).not.toContain('"type":"image"');
      expect(text).not.toContain('"type":"file"');
    });

    it("moves an image out of a heading, after it", () => {
      const { doc } = buildWith([{ k: "heading", level: 2, children: [t("Title "), { k: "image", src: "pic.png", alt: "A", title: null }] }]);
      expect(types(doc)).toEqual(["heading", "image"]);
    });

    it("splits a paragraph around an inline image", () => {
      const { doc, items } = buildWith([para(t("a"), { k: "image", src: "pic.png", alt: "A", title: "T" }, t("b"))]);
      expect(types(doc)).toEqual(["paragraph", "image", "paragraph"]);
      expect(flat(doc)).toContain("(T)");
      expect(items.find((i) => i.construct === "image")!.outcome).toBe("approximate");
    });

    it("maps lone links to blocks, keeping a differing label and title", () => {
      const lone = (text: string, href: string, title: string | null = null) => buildWith([para({ k: "text", text, marks: [], link: { href, title } })]);
      expect(types(lone("Page", "page.md").doc)).toEqual(["pageLink"]);
      expect(types(lone("Other", "page.md").doc)).toEqual(["pageLink", "paragraph"]);
      expect(flat(lone("Page", "page.md", "A title").doc)).toContain("A title");
      expect(types(lone("file.pdf", "file.pdf").doc)).toEqual(["file"]);
      expect(types(lone("Report", "file.pdf").doc)).toEqual(["file", "paragraph"]);
      expect(flat(lone("file.pdf", "file.pdf", "File title").doc)).toContain("File title");
    });

    it("keeps link titles and image links visible", () => {
      expect(flat(buildWith([para({ k: "text", text: "x", marks: [], link: { href: "https://e.com", title: "Tip" } })]).doc)).toContain("(Tip)");
      const linked = buildWith([para({ k: "image", src: "pic.png", alt: "A", title: null, link: { href: "https://e.com", title: null } })]);
      expect(flat(linked.doc)).toContain("(link: https://e.com)");
    });

    it("percent-encodes URLs only when that makes them safe", () => {
      expect(safeHref("https://e.com/a b")).toBe("https://e.com/a%20b");
      expect(safeHref("https://e.com/ok")).toBe("https://e.com/ok");
      expect(safeHref("tel:+1555")).toBeNull();
      expect(safeHref("javascript:alert(1)")).toBeNull();
      expect(safeHref("https://e.com/\uD800")).toBeNull();
    });

    it("flattens past the depth limit, keeping every word", () => {
      let block: Block = para(t("deepword"));
      for (let i = 0; i < 300; i++) block = { k: "quote", children: [block] };
      const { doc, items } = buildWith([block]);
      expect(flat(doc)).toContain("deepword");
      expect(items.some((i) => i.construct === "nesting")).toBe(true);
    });

    it("survives deep Markdown and HTML, keeping the text", () => {
      const quotes = `${"> ".repeat(150)}mdword\n`;
      expect(flat(docOf(md(quotes)).doc)).toContain("mdword");
      const nested = `${"<div>".repeat(100_000)}htmlword${"</div>".repeat(100_000)}`;
      expect(flat(docOf(html(nested)).doc)).toContain("htmlword");
      const inline = `${"<b>".repeat(2_000)}inlineword`;
      expect(flat(docOf(html(inline)).doc)).toContain("inlineword");
    }, 20_000);

    it("clamps huge spans before allocating, and flattens over-large tables", () => {
      const big = docOf(html('<table><tr><td colspan="999999">a</td></tr></table>'));
      expect(big.doc.content![0]!.content![0]!.content).toHaveLength(LIMITS.span);
      const over = docOf(html(`<table>${'<tr><td colspan="999">z</td></tr>'.repeat(200)}</table>`));
      expect(over.doc.content![0]!.type).toBe("paragraph");
      expect(over.items.some((i) => i.reason === "table too large; kept as paragraphs")).toBe(true);
      const wide = new Reporter("p");
      const rows = Array.from({ length: 400 }, () => Array.from({ length: 400 }, () => ({ header: false, blocks: [] })));
      const built = new DocBuilder({ pageId: "t", resolve: () => ({ kind: "unresolved", target: "" }), report: wide }).build([{ k: "table", rows }]);
      expect(built.content!.every((n) => n.type !== "table")).toBe(true);
    });

    it("repairs HTML shapes the schema can't hold", () => {
      expect(types(docOf(html("<h1>a<ul><li>b</li></ul></h1>")).doc)).toEqual(["heading", "bulletList"]);
      expect(types(docOf(html("<h1><ul><li>b</li></ul></h1>")).doc)).toEqual(["heading", "bulletList"]);
      expect(types(docOf(html("<li>orphan</li>")).doc)).toEqual(["bulletList"]);
      expect(types(docOf(html("<ul>text<li>x</li></ul>")).doc)).toEqual(["bulletList"]);
      expect(types(docOf(html("<ul><ul><li>a</li></ul></ul>")).doc)).toEqual(["bulletList"]);
      expect(types(docOf(html("<details>no summary</details>")).doc)).toEqual(["toggle"]);
      expect(types(docOf(html("<details><summary><ul><li>x</li></ul></summary></details>")).doc)).toEqual(["toggle"]);
      expect(types(docOf(html("<table></table>")).doc)).toEqual(["paragraph"]);
      expect(types(docOf(html("<table><tr></tr></table>")).doc)).toEqual(["paragraph"]);
      expect(flat(docOf(html('<a href="https://e.com"><div>block link</div></a>')).doc)).toContain("block link");
      expect(flat(docOf(html('<a href="https://e.com"></a>')).doc)).toContain("https://e.com");
      expect(flat(docOf(html("<pre><ul><li>in pre</li></ul></pre>")).doc)).toContain("in pre");
      expect(flat(docOf(html("<p><!-- c -->x</p><ul><!-- c --><li>y</li></ul>")).doc)).toContain("y");
      expect(docOf(html('<table><tr><td rowspan=2>a</td><td rowspan=2>b</td></tr><tr></tr><tr><td>c</td></tr></table>')).doc.content![0]!.content).toHaveLength(3);
      expect(docOf(html('<table><tr><td>a</td><td rowspan=2>b</td></tr><tr></tr></table>')).doc.content![0]!.content).toHaveLength(2);
      expect(docOf(html('<table><colgroup><col></colgroup><tfoot><tr><td colspan=x rowspan=-1>a</td></tr></tfoot></table>')).doc.content![0]!.type).toBe("table");
    });

    it("handles form controls and images without a usable source", () => {
      expect(flat(docOf(html('<input value="typed"><input type=hidden value="secret"><input>')).doc)).toContain("typed");
      expect(flat(docOf(html('<input type=hidden value="secret">')).doc)).not.toContain("secret");
      expect(flat(docOf(html("<p><input type=checkbox checked> a <input type=radio></p>")).doc)).toContain("[x] a [ ]");
      expect(flat(docOf(html("<select><option>one</option></select>")).doc)).toContain("one");
      expect(flat(docOf(html('<img alt="only alt">')).doc)).toContain("only alt");
      expect(flat(docOf(html('<a href="https://e.com"><img alt="in link"></a>')).doc)).toContain("in link");
      expect(types(docOf(html('<a href="https://e.com"><img src="https://e.com/a.png"></a>')).doc)).toEqual(["image", "paragraph"]);
    });

    it("reports hidden content and styling once per file", () => {
      const { items, doc } = docOf(html('<p style="display:none">h1</p><p hidden class="c">h2</p>'));
      expect(flat(doc)).toContain("h1");
      expect(items.find((i) => i.construct === "hidden")!.count).toBe(2);
      expect(items.find((i) => i.construct === "styling")!.count).toBe(1);
    });

    it("reports comments before and after the body", () => {
      const { items } = docOf(html("<!-- a --><html><!-- b --><head><!-- c --></head><body>x</body></html><!-- d -->"));
      expect(items.find((i) => i.construct === "comment")!.count).toBeGreaterThanOrEqual(3);
    });

    it("reads a leading divider and heading as Markdown, not front matter", () => {
      const { doc } = docOf(md("---\n### Heading\n---\nAfter\n"));
      expect(types(doc)).toContain("heading");
      expect(flat(doc)).toContain("Heading");
      expect(md("---\n---\nBody\n").properties).toEqual(Object.create(null));
    });

    it("keeps unknown Markdown constructs' text, and handles undefined references", () => {
      expect(flat(docOf(md("[not a ref][missing] ![nor][this]\n")).doc)).toContain("not a ref");
      const blocks: Block[] = [{ k: "code", language: "a\0b", text: "" }];
      expect(buildWith(blocks).doc.content![0]!.attrs!["language"]).toBe("a\uFFFDb");
    });

    it("splits mixed task lists and keeps numbering", () => {
      const e = (checked: boolean | null) => ({ checked, blocks: [para(t("x"))] });
      const { blocks, split } = listBlocks([e(null), e(true), e(null), e(null)], true, 5);
      expect(split).toBe(true);
      expect(blocks.map((b) => (b.k === "list" ? `list@${b.start}` : b.k))).toEqual(["list@5", "todo", "list@7"]);
      expect(listBlocks([e(true)], false, 1).split).toBe(false);
      expect(listBlocks([], false, 1).blocks).toEqual([]);
    });

    it("extracts plain lines from every block kind", () => {
      expect(blockLines({ k: "divider" })).toEqual([]);
      expect(blockLines({ k: "code", language: null, text: "a\nb" })).toEqual(["a", "b"]);
      expect(blockLines({ k: "table", rows: [[{ header: true, blocks: [para(t("a"))] }, { header: false, blocks: [para({ k: "image", src: "", alt: "b", title: null })] }]] })).toEqual(["a | b"]);
      expect(blockLines(para(t("a"), { k: "break" }, t("b")))).toEqual(["a\nb"]);
      expect(blockLines({ k: "todo", checked: true, children: [para(t("x")), para(t("y"))] })).toEqual(["[x] x", "y"]);
      expect(blockLines({ k: "todo", checked: false, children: [] })).toEqual(["[ ] "]);
      expect(blockLines({ k: "list", ordered: false, start: 1, items: [[para(t("x"))]] })).toEqual(["x"]);
    });
  });
});
