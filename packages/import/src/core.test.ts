import { describe, expect, it } from "vitest";
import { because } from "./reasons.ts";
import { basename, dirname, extension, joinPath, normalizeImportPath, stem } from "./paths.ts";
import { Reporter } from "./report.ts";
import { clean, decodeText, idOf, isClean, sha256 } from "./text.ts";

const ok = (p: string) => {
  const r = normalizeImportPath(p);
  if (!r.ok) throw new Error(r.reason.text);
  return r.path;
};

describe("paths, text and report", () => {
  describe("positive", () => {
    it("normalizes separators, dot segments and Unicode", () => {
      expect(ok("a/b.md")).toBe("a/b.md");
      expect(ok("a\\b\\c.md")).toBe("a/b/c.md");
      expect(ok("./a//b/./c.md")).toBe("a/b/c.md");
      expect(ok("cafe\u0301.md")).toBe("café.md");
      expect(ok("100%.md")).toBe("100%.md");
    });

    it("splits paths", () => {
      expect([dirname("a/b/c.md"), dirname("c.md"), basename("a/b.md"), stem("a/b.tar.gz"), stem(".hidden"), extension("a/B.MD"), extension(".hidden"), extension("noext"), joinPath("", "x"), joinPath("a", "x")]).toEqual(["a/b", "", "b.md", "b.tar", ".hidden", "md", "", "", "x", "a/x"]);
    });

    it("decodes UTF-8, strips its BOM, and decodes UTF-16 with a BOM", () => {
      expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toMatchObject({ text: "a", replaced: false, encoding: "utf-8" });
      expect(decodeText(new Uint8Array([0xff, 0xfe, 0x61, 0x00]))).toMatchObject({ text: "a", encoding: "utf-16le" });
      expect(decodeText(new Uint8Array([0xfe, 0xff, 0x00, 0x61]))).toMatchObject({ text: "a", encoding: "utf-16be" });
    });

    it("aggregates report items by construct, outcome and reason", () => {
      const r = new Reporter("f.md");
      r.add("p", "exact", { line: 1 });
      r.add("p", "exact", { line: 2 });
      r.add("p", "approximate", { reason: because("raw-html"), preserved: "kept" });
      expect(r.toItems()).toEqual([
        { file: "f.md", construct: "p", outcome: "approximate", count: 1, sampleLines: [], reason: "raw HTML kept as text", code: "raw-html", preserved: ["kept"] },
        { file: "f.md", construct: "p", outcome: "exact", count: 2, sampleLines: [1, 2] },
      ]);
    });

    it("merges reports", () => {
      const a = new Reporter("f");
      const b = new Reporter("g");
      a.add("x", "exact", { line: 1 });
      b.add("x", "exact", { line: 2 });
      b.add("y", "skipped", { reason: because("styling"), preserved: "p" });
      b.add("z", "approximate", { preserved: "q" });
      a.add("z", "approximate", { preserved: "o" });
      a.merge(b.toItems());
      const items = a.toItems();
      expect(items.find((i) => i.construct === "x")).toMatchObject({ file: "f", count: 2, sampleLines: [1, 2] });
      expect(items.find((i) => i.construct === "y")).toMatchObject({ file: "f", preserved: ["p"] });
      expect(items.find((i) => i.construct === "z")).toMatchObject({ count: 2, preserved: ["o", "q"] });
    });
  });

  describe("negative", () => {
    it.each([
      ["", "empty"],
      ["./", "empty"],
      ["/etc/passwd", "absolute"],
      ["\\\\server\\share", "absolute"],
      ["C:\\x.md", "absolute"],
      ["c:/x.md", "absolute"],
      ["../x.md", "escapes"],
      ["a/../../x.md", "escapes"],
      ["a\\..\\x.md", "escapes"],
      ["%2e%2e/x.md", "escapes"],
      ["%2e%2e%2fx.md", "escapes"],
      ["%252e%252e%252fx.md", "escapes"],
      ["..%5cx.md", "escapes"],
      ["%2fetc", "absolute"],
      ["a\u0000b.md", "control"],
      ["a%00b.md", "control"],
      ["a\nb.md", "control"],
      ["evil\u202Efdp.md", "bidirectional"],
      ["evil\u2066x.md", "bidirectional"],
      ["bad\uD800.md", "Unicode"],
    ])("refuses %j", (path, reason) => {
      const r = normalizeImportPath(path);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason.text).toContain(reason);
    });

    it("refuses a non-string path", () => {
      expect(normalizeImportPath(undefined as unknown as string).ok).toBe(false);
    });

    it("flags invalid UTF-8 as replaced", () => {
      expect(decodeText(new Uint8Array([0x61, 0xff, 0x62]))).toMatchObject({ text: "a\uFFFDb", replaced: true });
    });

    it("replaces NUL and lone surrogates", () => {
      expect(clean("a\0b\uD800")).toBe("a\uFFFDb\uFFFD");
      expect(isClean("a\0")).toBe(false);
      expect(isClean("\uDC00")).toBe(false);
      expect(isClean("ok 😀")).toBe(true);
    });
  });

  describe("edge cases", () => {
    it("doesn't treat a dotted name or literal percent as traversal", () => {
      expect(ok("..hidden/a..b.md")).toBe("..hidden/a..b.md");
      expect(ok("50%off/%zz.md")).toBe("50%off/%zz.md");
      expect(ok("%e4%zz/%2e.md")).toBe("%e4%zz/%2e.md");
    });

    it("ids are stable, and parts can't run together", () => {
      expect(idOf("x", "ab", "c")).toBe(idOf("x", "ab", "c"));
      expect(idOf("x", "ab", "c")).not.toBe(idOf("x", "a", "bc"));
      expect(idOf("x", 1)).toMatch(/^x_[0-9a-f]{24}$/);
      expect(sha256("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    });

    it("caps samples and preserved text", () => {
      const r = new Reporter("f");
      for (let i = 0; i < 30; i++) r.add("c", "approximate", { line: i, preserved: "x".repeat(500) });
      const [item] = r.toItems();
      expect(item!.count).toBe(30);
      expect(item!.sampleLines).toHaveLength(5);
      expect(item!.preserved).toHaveLength(20);
      expect(item!.preserved![0]).toHaveLength(200);
    });

    it("sorts items deterministically regardless of insertion order", () => {
      const a = new Reporter("f");
      const b = new Reporter("f");
      a.add("b", "exact");
      a.add("a", "skipped", { reason: because("styling") });
      a.add("a", "skipped", { reason: because("cdata") });
      b.add("a", "skipped", { reason: because("cdata") });
      b.add("a", "skipped", { reason: because("styling") });
      b.add("b", "exact");
      expect(a.toItems()).toEqual(b.toItems());
    });
  });
});
