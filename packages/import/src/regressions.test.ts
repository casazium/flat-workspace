import { parseDoc } from "@workspace/editor";
import { describe, expect, it } from "vitest";
import { because } from "./reasons.ts";
import { safeHref } from "./build.ts";
import { importFiles } from "./importer.ts";
import { LIMITS } from "./limits.ts";
import { detectDelimiter, readCsv } from "./readers/csv.ts";
import { inferColumn } from "./readers/infer.ts";
import { readHtml } from "./readers/html.ts";
import { readMarkdown } from "./readers/markdown.ts";
import { Reporter } from "./report.ts";
import { decodeText, isClean } from "./text.ts";
import { buildPage } from "./testing.ts";
import type { ImportBundle, ProseMirrorJson } from "./types.ts";

/** One test per finding from the adversarial code review, each with the input that broke the first version. */
const e = new TextEncoder();
const f = (path: string, text: string) => ({ path, bytes: e.encode(text) });
const fileItem = (b: ImportBundle, file: string) => b.report.items.find((i) => i.file === file && i.construct === "file");
const pageOf = (b: ImportBundle, path: string) => b.pages.find((p) => p.path === path)!;
const json = (x: unknown) => JSON.stringify(x);
const docOf = (file: ReturnType<typeof readMarkdown>) => {
  const report = new Reporter(file.path);
  report.merge(file.report);
  const doc = buildPage(file, report);
  parseDoc(doc);
  return { doc, items: report.toItems() };
};
const count = (items: { construct: string; count: number }[], construct: string) => items.filter((i) => i.construct === construct).reduce((n, i) => n + i.count, 0);
const nonExact = (items: { construct: string; outcome: string }[], construct: string) => items.some((i) => i.construct === construct && i.outcome !== "exact");
const flat = (d: ProseMirrorJson): string => (d.text ?? "") + (d.content ?? []).map(flat).join("|");

describe("code review regressions", () => {
  describe("positive", () => {
    it("the first of two reference definitions wins, and the other stays visible", () => {
      const { doc, items } = docOf(readMarkdown("[x]\n\n[x]: https://one.example/\n[x]: https://two.example/\n", "p.md"));
      expect(json(doc)).toContain("https://one.example/");
      expect(flat(doc)).toContain("[x]: https://two.example/");
      expect(count(items, "definition")).toBe(2);
    });

    it("flattening into a table cell keeps links, image sources and task state", () => {
      const link = docOf(readHtml('<table><tr><td><ul><li><a href="https://e.com/x">click</a></li></ul></td></tr></table>', "p.html"));
      expect(json(link.doc)).toContain("https://e.com/x");
      const image = docOf(readHtml('<table><tr><td><ul><li><img src="https://e.com/i.png"></li></ul></td></tr></table>', "p.html"));
      expect(flat(image.doc)).toContain("https://e.com/i.png");
      const task = docOf(readHtml("<table><tr><td><ul><li><input type=checkbox checked> done</li></ul></td></tr></table>", "p.html"));
      expect(flat(task.doc)).toContain("[x] done");
    });

    it("keeps an existing percent escape when encoding a URL", () => {
      expect(safeHref("https://e.com/a b%20c")).toBe("https://e.com/a%20b%20c");
      expect(safeHref("https://e.com/?q=50%25 off")).toBe("https://e.com/?q=50%25%20off");
      expect(safeHref("java\tscript:alert(1)")).toBeNull();
    });

    it("keeps a delimiter when most rows fit, reporting the ragged ones", () => {
      const ragged = readCsv("a,b,c\n1,2,3\n4,5,6\n7\n8,9,0\n1,2,3\n9\n", "d.csv");
      expect(ragged.columns).toHaveLength(3);
      expect(ragged.report.some((i) => i.reason === "short row padded with empty cells")).toBe(true);
      expect(readCsv("a,b,c\n1,2\n3,4\n5,6,7\n", "d.csv").columns).toHaveLength(3);
    });

    it("a .tsv file is split on tabs even when its cells hold commas", () => {
      const db = readCsv("name\tnote\nSmith, J\ta, b\nJones, A\tc, d\n", "d.tsv");
      expect(db.columns.map((c) => c.property.name)).toEqual(["name", "note"]);
      expect(db.rows[0]!.raw).toEqual(["Smith, J", "a, b"]);
    });
  });

  describe("negative", () => {
    it("survives many wide tables on one small page, keeping the source", async () => {
      const table = `|${" a |".repeat(300)}\n|${"-|".repeat(300)}\n${"| x |\n".repeat(300)}\n`;
      const b = await importFiles([f("t.md", table.repeat(20)), f("ok.md", "fine")]);
      expect(fileItem(b, "t.md")!.outcome).toBe("failed");
      expect(pageOf(b, "ok.md")).toBeDefined();
    }, 30_000);

    it("survives a long reference repeated thousands of times", async () => {
      const b = await importFiles([f("r.md", `[r]: https://e.com/${"a".repeat(200_000)}\n\n${"[r] ".repeat(3_000)}\n`), f("t.md", `[r]: https://e.com "${"t".repeat(200_000)}"\n\n${"[r] ".repeat(3_000)}\n`), f("ok.md", "fine")]);
      expect(fileItem(b, "r.md")!.outcome).toBe("failed");
      expect(fileItem(b, "t.md")!.outcome).toBe("failed");
      expect(pageOf(b, "ok.md")).toBeDefined();
    }, 30_000);

    it("survives a long YAML string repeated through aliases, keeping it as code", async () => {
      const source = `---\na: &a "${"x".repeat(200_000)}"\nb: [${Array(3_000).fill("*a").join(",")}]\n---\nbody\n`;
      const b = await importFiles([f("y.md", source)]);
      expect(pageOf(b, "y.md").doc.content![0]!.type).toBe("code");
      expect(flat(pageOf(b, "y.md").doc)).toContain("body");
    }, 30_000);

    it("refuses very long and very deep paths without crashing", async () => {
      const b = await importFiles([f(`${"a/".repeat(20_000)}x.md`, "deep"), f(`${"b".repeat(LIMITS.pathChars + 1)}.md`, "long"), f(`${"c/".repeat(LIMITS.pathSegments - 1)}ok.md`, "fits"), f("ok.md", "fine")]);
      expect(b.report.items.filter((i) => i.reason === "path is too long or too deep")).toHaveLength(2);
      expect(pageOf(b, "ok.md")).toBeDefined();
      expect(b.pages.some((p) => p.path.endsWith("/ok.md"))).toBe(true);
    }, 30_000);

    it("caps the number of folders", async () => {
      const original = LIMITS.folders;
      Object.defineProperty(LIMITS, "folders", { value: 2, configurable: true });
      try {
        const b = await importFiles([f("a/b/one.md", "1"), f("a/b/two.md", "2"), f("c/three.md", "3")]);
        expect(b.pages.some((p) => p.path === "c/three.md")).toBe(false);
        expect(b.pages.some((p) => p.path === "a/b/two.md")).toBe(true);
        expect(b.report.items.some((i) => i.reason === "import has too many folders")).toBe(true);
      } finally {
        Object.defineProperty(LIMITS, "folders", { value: original });
      }
    });

    it("no file can take another page's id", async () => {
      const a = await importFiles([f("a.md/x.md", "child"), f("dir:a.md", "x"), f("folder:a.md.md", "y")]);
      expect(new Set(a.pages.map((p) => p.id)).size).toBe(a.pages.length);
      const b = await importFiles([f("é.md", "1"), f("é.md", "2"), f("raw:é.md", "3")]);
      expect(new Set(b.pages.map((p) => p.id)).size).toBe(3);
    });

    it("survives many ordinary large files, keeping earlier ones", async () => {
      const file = "word word\n\n".repeat(LIMITS.markdownBlocks);
      // This tests the output budget, so a slow machine must not trip the wall-clock deadline: a timed-out file holds almost no output.
      const b = await importFiles(Array.from({ length: 12 }, (_, i) => f(`p${String(i).padStart(2, "0")}.md`, file)), { deadlineMs: 120_000 });
      expect(b.pages).toHaveLength(12);
      const skipped = b.report.items.filter((i) => i.reason?.includes("import output is too large"));
      expect(skipped.length).toBeGreaterThan(0);
      expect(pageOf(b, "p00.md").doc.content!.length).toBe(LIMITS.markdownBlocks);
      expect(b.report.items.filter((i) => i.outcome === "failed")).toEqual([]);
    }, 300_000);

    it("falls back when one link's URL would be copied onto many text nodes", async () => {
      const source = `[${"**a** b ".repeat(1_000)}](https://e.com/${"x".repeat(200_000)})\n`;
      const b = await importFiles([f("l.md", source), f("ok.md", "fine")]);
      expect(fileItem(b, "l.md")!.outcome).toBe("failed");
      expect(pageOf(b, "ok.md")).toBeDefined();
    }, 30_000);

    it("the output budget gives the same result with any number of workers", async () => {
      const original = LIMITS.importOutputCost;
      Object.defineProperty(LIMITS, "importOutputCost", { value: 60_000, configurable: true });
      try {
        const input = ["a", "b", "c", "d"].map((n, i) => f(`${n}.md`, "word\n\n".repeat(20 + i * 20)));
        const runs = await Promise.all([1, 2, 3].map((workers) => importFiles(input, { workers })));
        expect(json(runs[1])).toBe(json(runs[0]));
        expect(json(runs[2])).toBe(json(runs[0]));
        expect(runs[0]!.report.items.some((i) => i.reason?.includes("too large"))).toBe(true);
      } finally {
        Object.defineProperty(LIMITS, "importOutputCost", { value: original });
      }
    }, 30_000);

    it("adding a colliding file doesn't change an existing page's id", async () => {
      const alone = await importFiles([f("é.md", "1")]);
      const both = await importFiles([f("é.md", "1"), f("e\u0301.md", "2")]);
      expect(both.pages.map((p) => p.id)).toContain(alone.pages[0]!.id);
      expect(new Set(both.pages.map((p) => p.id)).size).toBe(2);
    });

    it("a file and a folder with the same name keep different ids", async () => {
      const b = await importFiles([f("x.md", "file"), f("x.md/y.md", "child")]);
      expect(new Set(b.pages.map((p) => p.id)).size).toBe(b.pages.length);
      expect(b.pages.length).toBe(3);
    });

    it("a link never points at a database that was skipped", async () => {
      const original = LIMITS.importCells;
      Object.defineProperty(LIMITS, "importCells", { value: 1, configurable: true });
      try {
        const b = await importFiles([f("a.md", "[big](big.csv)\n"), f("big.csv", "x\n1\n2\n3\n")]);
        expect(b.databases).toEqual([]);
        expect(json(pageOf(b, "a.md").doc)).not.toContain("pageLink");
        expect(flat(pageOf(b, "a.md").doc)).toContain("big (big.csv)");
      } finally {
        Object.defineProperty(LIMITS, "importCells", { value: original });
      }
    });

    it("flags formula payloads in every column type", () => {
      const payload = readCsv("c\n-2+3+cmd|'/c calc'!A1\nplain\n", "d.csv");
      expect(payload.report.some((i) => i.construct === "formula-text")).toBe(true);
      const select = readCsv('c\n"=HYPERLINK(""x"")"\n"=HYPERLINK(""x"")"\n"=HYPERLINK(""x"")"\nb\n', "d.csv");
      expect(select.columns[0]!.property.type).toBe("select");
      expect(select.report.some((i) => i.construct === "formula-text")).toBe(true);
      expect(readCsv("n\n-5\n3\n", "d.csv").report.some((i) => i.construct === "formula-text")).toBe(false);
      expect(readCsv("n\nx\n-\n", "d.csv").report.some((i) => i.construct === "formula-text")).toBe(false);
    });

    it.each([
      ["any three-decimal value", "amount", ["1.250", "980", "3.400", "12"]],
      ["fixed-scale values under a version name", "version", ["1.10", "1.11", "1.12", "2.10"]],
      ["mixed values under a version name", "version", ["1", "1.1", "1.2", "2"]],
      ["mixed-length integers under a zip name", "zip", ["94107", "1234", "60601"]],
      ["integers under an id name", "user_id", ["1", "22", "333"]],
    ])("doesn't call %s certain", (_n, header, cells) => {
      expect(inferColumn(header, cells)).toMatchObject({ type: "number", confidence: "needs-confirmation" });
    });

    it("a third value keeps a yes/no column from being a checkbox", () => {
      expect(inferColumn("ok", ["yes", "no", "maybe"]).type).toBe("text");
      expect(inferColumn("ok", ["true", "false", "unknown"]).type).toBe("text");
    });

    it("keeps ordinary quantities certain", () => {
      expect(inferColumn("price", ["5.50", "3.25"]).confidence).toBe("certain");
      expect(inferColumn("qty", ["1", "22", "333"]).confidence).toBe("certain");
      expect(inferColumn("valid", ["1", "22", "333"]).confidence).toBe("certain");
    });

    it("a doubtful delimiter is chosen but reported, in both directions", () => {
      const prose = readCsv("Well, first, we met, then left\nA second line\nThird, line, here, now\nFourth, line, of, text\n", "d.csv");
      expect(prose.report.find((i) => i.construct === "delimiter")!.outcome).toBe("approximate");
      const halved = readCsv("name,note\na\nb,x\nc\nd,y\ne\n", "d.csv");
      expect(halved.columns).toHaveLength(1);
      expect(halved.report.find((i) => i.construct === "delimiter")).toMatchObject({ outcome: "approximate", reason: expect.stringContaining("one column") });
    });

    it("never launders an invisible character into a URL's host", () => {
      expect(safeHref("https://e.com\u200b.evil.com/")).toBeNull();
      expect(safeHref("https://e.com /a")).toBeNull();
      expect(safeHref("https://e.com/a\u200bb")).toBe("https://e.com/a%E2%80%8Bb");
      expect(safeHref("mailto:a b@e.com")).toBeNull();
    });

    it("a delimiter that exceeds a limit disqualifies only that reading", () => {
      const text = `a,b\n"x","${";".repeat(10)}"\n1,${";".repeat(1_200)}\n`;
      expect(detectDelimiter(text).delimiter).toBe(",");
      expect(readCsv(text, "d.csv").columns).toHaveLength(2);
    });
  });

  describe("edge cases", () => {
    it.each([
      ["nested elements in pre", '<pre><code>x <a href="https://e.com/k">link</a> <b>b</b></code></pre>', "pre"],
      ["reversed numbering", "<ol reversed start=5><li>a</li></ol>", "ol"],
      ["lettered numbering", "<ol type=A><li>a</li></ol>", "ol"],
      ["a custom item number", "<ol><li value=10>a</li></ol>", "ol"],
      ["a second title", "<title>A</title><title>B</title>", "title"],
    ])("doesn't call %s exact", (_n, source, construct) => {
      expect(nonExact(docOf(readHtml(source, "p.html")).items, construct)).toBe(true);
    });

    it("keeps image alt text in pre, and the first title", () => {
      expect(flat(docOf(readHtml('<pre>a <img alt="ALT"></pre>', "p.html")).doc)).toContain("ALT");
      expect(readHtml("<title>A</title><title>B</title>", "p.html").title).toBe("A");
    });

    it("doesn't call formatted link labels, numbered tasks or a query exact", async () => {
      const b = await importFiles([f("a.md", "[**Title**](t.md)\n"), f("n.md", "3. [ ] a\n"), f("q.md", "[r.pdf](r.pdf?raw=1)\n"), f("t.md", "# Title\n"), { path: "r.pdf", bytes: new Uint8Array([1]) }]);
      const of = (file: string, construct: string) => b.report.items.filter((i) => i.file === file && i.construct === construct);
      expect(of("a.md", "link")[0]!.outcome).toBe("approximate");
      expect(of("n.md", "list")[0]!.outcome).toBe("approximate");
      expect(of("q.md", "link")[0]).toMatchObject({ outcome: "approximate", preserved: ["?raw=1"] });
    });

    it("reports UTF-16 with a lone surrogate as changed", () => {
      expect(decodeText(new Uint8Array([0xff, 0xfe, 0x00, 0xd8, 0x61, 0x00]))).toMatchObject({ replaced: true, encoding: "utf-16le" });
    });

    it("never cuts an emoji in half in a preserved excerpt", () => {
      const r = new Reporter("f");
      r.add("c", "approximate", { preserved: `${"x".repeat(199)}😀tail`, reason: because("parse-error", { message: "bad\uD800" }) });
      const [item] = r.toItems();
      expect(isClean(item!.preserved![0]!)).toBe(true);
      expect(item!.preserved![0]).toBe("x".repeat(199));
      expect(item!.reason).toBe("bad�");
    });

    it("counts a link wrapping an image, content past the depth limit, and comments in tables and pre", () => {
      const linked = docOf(readMarkdown("[![a](https://e.com/i.png)](https://e.com)\n", "p.md"));
      expect(count(linked.items, "link")).toBe(1);
      expect(count(linked.items, "image")).toBe(1);
      const deep = docOf(readHtml(`${"<div>".repeat(200)}<a href="https://e.com/x">l</a><img src=i.png>${"</div>".repeat(200)}`, "p.html"));
      expect(count(deep.items, "link")).toBe(1);
      expect(count(deep.items, "image")).toBe(1);
      const deepMd = docOf(readMarkdown(`${"> ".repeat(130)}[l](https://e.com) ![i](x.png)\n`, "p.md"));
      expect(count(deepMd.items, "link")).toBe(1);
      expect(count(deepMd.items, "image")).toBe(1);
      const comments = docOf(readHtml("<table><!-- 1 --><tbody><!-- 2 --><tr><!-- 3 --><td>x</td></tr></tbody></table><pre>a<!-- 4 -->b</pre>", "p.html"));
      expect(count(comments.items, "comment")).toBe(4);
    });

    it("hands back properties that can't touch a prototype", async () => {
      const b = await importFiles([f("p.md", "---\n__proto__: {polluted: true}\nm:\n  __proto__: {x: 1}\n---\nbody\n")]);
      const { properties } = pageOf(b, "p.md");
      expect(Object.getPrototypeOf(properties)).toBeNull();
      expect(Object.hasOwn(properties, "__proto__")).toBe(true);
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    });
  });
});
