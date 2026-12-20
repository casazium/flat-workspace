import { parseDoc } from "@workspace/editor";
import { describe, expect, it, vi } from "vitest";
import { READER_VERSION, resolveRelative } from "./importer.ts";
import { importFiles } from "./node.ts";
import { LIMITS } from "./limits.ts";
import { ParsePool } from "./pool.ts";
import type { ImportInput } from "./types.ts";
import { handleJob, parseJob } from "./worker/handler.ts";

const e = new TextEncoder();
const f = (path: string, text: string) => ({ path, bytes: e.encode(text) });
const items = (b: Awaited<ReturnType<typeof importFiles>>, construct: string) => b.report.items.filter((i) => i.construct === construct);
/** Formatting-element amplification: 32 KB of this runs parse5 out of memory. */
const amplifier = (n: number) => `<p>${Array.from({ length: n }, (_, i) => `<b a${i}>`).join("")}</p>${"<p>x</p>".repeat(n)}`;

describe("import", () => {
  describe("positive", () => {
    it("imports a mixed folder into pages, databases and attachments", async () => {
      const b = await importFiles([f("docs/a.md", "# A\n\n[B](b.html)\n"), f("docs/b.html", "<title>B</title><p>x</p>"), f("docs/t.csv", "a\n1\n"), { path: "docs/i.png", bytes: new Uint8Array([1]) }]);
      expect(b.readerVersion).toBe(READER_VERSION);
      expect(b.pages.map((p) => p.path)).toEqual(["docs", "docs/a.md", "docs/b.html"]);
      expect(b.databases.map((d) => d.path)).toEqual(["docs/t.csv"]);
      expect(b.databases[0]!.parentId).toBe(b.pages[0]!.id);
      expect(b.attachments[0]).toMatchObject({ path: "docs/i.png", bytes: 1 });
      expect(JSON.stringify(b.pages[1]!.doc)).toContain(b.pages[2]!.id);
      for (const p of b.pages) expect(() => parseDoc(p.doc)).not.toThrow();
    });

    it("orders parents before children", async () => {
      const b = await importFiles([f("z/y/x/p.md", "x"), f("a.md", "x")]);
      const seen = new Set<string>();
      for (const p of b.pages) {
        if (p.parentId) expect(seen.has(p.parentId)).toBe(true);
        seen.add(p.id);
      }
    });

    it("uses an index file for its folder, index before README, case-insensitively", async () => {
      const b = await importFiles([f("d/ReadMe.md", "# R\n"), f("d/INDEX.md", "# I\n"), f("d/x.md", "[up](INDEX.md) [folder](../d)\n")]);
      const folder = b.pages.find((p) => p.path === "d/INDEX.md")!;
      expect(folder.title).toBe("I");
      expect(folder.parentId).toBeNull();
      expect(b.pages.find((p) => p.path === "d/ReadMe.md")!.parentId).toBe(folder.id);
      expect(b.pages.some((p) => p.path === "d")).toBe(false);
      expect(JSON.stringify(b.pages.find((p) => p.path === "d/x.md")!.doc)).toContain(folder.id);
    });

    it("links a CSV file as a page target", async () => {
      const b = await importFiles([f("a.md", "[t](t.csv)\n"), f("t.csv", "x\n1\n")]);
      expect(JSON.stringify(b.pages[0]!.doc)).toContain(b.databases[0]!.id);
    });
  });

  describe("negative", () => {
    it("refuses bad paths, and exact duplicates, and keeps going", async () => {
      const b = await importFiles([f("../evil.md", "x"), f("/abs.md", "x"), f("dup.md", "1"), f("dup.md", "2"), f("ok.md", "fine")]);
      expect(b.pages.map((p) => p.path)).toEqual(["ok.md"]);
      expect(items(b, "path").filter((i) => i.outcome === "skipped").reduce((n, i) => n + i.count, 0)).toBe(4);
    });

    it("keeps an oversized Markdown file's text, as code", async () => {
      const big = `word ${"x".repeat(LIMITS.markdownBytes)}`;
      const b = await importFiles([f("big.md", big), f("ok.md", "fine")]);
      const report = b.report.items.find((i) => i.file === "big.md" && i.construct === "file")!;
      expect(report.outcome).toBe("skipped");
      expect(b.pages.find((p) => p.path === "ok.md")).toBeDefined();
      // A file at the limit is parsed in full. This tests the size limit, not the deadline, so a slow machine must not
      // trip the wall-clock deadline: on a loaded CI runner this parse took over 10 seconds (0.6 s on a laptop).
      const just = await importFiles([f("edge.md", "x".repeat(LIMITS.markdownBytes))], { deadlineMs: 120_000 });
      expect(items(just, "file")).toEqual([]);
    }, 300_000);

    it("keeps a hostile Markdown file's source when the parser refuses it", async () => {
      const b = await importFiles([f("deep.md", `${">".repeat(16_000)} survived\n`), f("slow.md", `${"*a**b".repeat(20_000)}survived2`), f("ok.md", "fine")]);
      for (const path of ["deep.md", "slow.md"]) {
        expect(b.report.items.find((i) => i.file === path && i.construct === "file")!.outcome).toBe("failed");
      }
      expect(JSON.stringify(b.pages.find((p) => p.path === "deep.md")!.doc)).toContain("survived");
      expect(JSON.stringify(b.pages.find((p) => p.path === "slow.md")!.doc)).toContain("survived2");
      expect(b.pages.find((p) => p.path === "ok.md")).toBeDefined();
    }, 30_000);

    it("contains an out-of-memory parse to one file and recovers the pool", async () => {
      const pool = new ParsePool({ size: 1, memoryMb: 48 });
      try {
        const crash = await pool.run({ path: "a.html", format: "html", bytes: e.encode(amplifier(2_000)) });
        expect(crash).toMatchObject({ ok: false, backstop: true });
        expect(pool.replaced).toBeGreaterThanOrEqual(1);
        const next = await pool.run({ path: "b.md", format: "markdown", bytes: e.encode("# fine\n") });
        expect(next.ok).toBe(true);
      } finally {
        await pool.close();
      }
    }, 60_000);

    it("keeps the source of a file that ran the parser out of memory", async () => {
      const b = await importFiles([f("a.html", amplifier(2_000)), f("ok.md", "fine")], { workers: 1, memoryMb: 48 });
      expect(b.report.items.find((i) => i.file === "a.html" && i.construct === "file")!.outcome).toBe("failed");
      expect(b.pages.find((p) => p.path === "ok.md")!.title).toBe("ok");
    }, 60_000);

    it("terminates a parse past its deadline", async () => {
      const pool = new ParsePool({ size: 1, deadlineMs: 5 });
      try {
        const slow = await pool.run({ path: "a.csv", format: "csv", bytes: e.encode("a,b\n1,2\n".repeat(150_000)) });
        expect(slow).toMatchObject({ ok: false, reason: { code: "parse-timed-out", text: "parsing timed out" }, backstop: true });
      } finally {
        await pool.close();
      }
    }, 30_000);

    it("refuses bad pool use", async () => {
      expect(() => new ParsePool({ size: 0 })).toThrow(RangeError);
      const pool = new ParsePool({ size: 1 });
      await pool.close();
      await expect(pool.run({ path: "a.md", format: "markdown", bytes: e.encode("x") })).rejects.toThrow("closed");
    });

    it("turns parser errors into results rather than throwing", () => {
      expect(handleJob({ path: "f.html", format: "html", bytes: e.encode("<frameset></frameset>") })).toMatchObject({ ok: false, backstop: false });
      expect(handleJob({ path: "d.md", format: "markdown", bytes: e.encode(`${">".repeat(16_000)}x`) })).toMatchObject({ ok: false });
      expect(handleJob({ path: "ok.md", format: "markdown", bytes: e.encode("x") })).toMatchObject({ ok: true });
    });

    it("enforces the import-wide limits", async () => {
      const originalFiles = LIMITS.files;
      Object.defineProperty(LIMITS, "files", { value: 2, configurable: true });
      try {
        const b = await importFiles([f("a.md", "x"), f("b.md", "x"), f("c.md", "x")]);
        expect(b.pages).toHaveLength(2);
        expect(items(b, "file")[0]).toMatchObject({ file: "c.md", outcome: "skipped" });
      } finally {
        Object.defineProperty(LIMITS, "files", { value: originalFiles });
      }
      const originalCells = LIMITS.importCells;
      Object.defineProperty(LIMITS, "importCells", { value: 2, configurable: true });
      try {
        const b = await importFiles([f("a.csv", "x\n1\n2\n"), f("b.csv", "y\n1\n")]);
        expect(b.databases.map((d) => d.path)).toEqual(["a.csv"]);
        expect(b.report.items.find((i) => i.file === "b.csv" && i.construct === "file")!.outcome).toBe("skipped");
      } finally {
        Object.defineProperty(LIMITS, "importCells", { value: originalCells });
      }
    });

    it("never makes a network request", async () => {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      await importFiles([f("a.md", "![x](https://example.com/a.png)\n"), f("b.html", '<img src="https://example.com/b.png"><iframe src="https://example.com"></iframe>')]);
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });
  });

  describe("edge cases", () => {
    const sample = (): ImportInput => [f("b/one.md", "# One\n\n[two](two.md)\n"), f("b/two.md", "# Two\n"), f("a.csv", "x,y\n1,a\n"), f("c.html", "<p>x</p>"), { path: "b/i.png", bytes: new Uint8Array([1, 2]) }];

    it("gives an identical bundle for any input order and worker count", async () => {
      const first = JSON.stringify(await importFiles(sample(), { workers: 1 }));
      expect(JSON.stringify(await importFiles([...sample()].reverse(), { workers: 2 }))).toBe(first);
      expect(JSON.stringify(await importFiles(sample(), { workers: 1 }))).toBe(first);
    });

    it("changes only the linking page's output hash when a link target appears", async () => {
      const before = await importFiles([f("a.md", "[b](b.md)\n"), f("c.md", "c\n")]);
      const after = await importFiles([f("a.md", "[b](b.md)\n"), f("c.md", "c\n"), f("b.md", "# b\n")]);
      const page = (x: typeof before, path: string) => x.pages.find((p) => p.path === path)!;
      expect(page(after, "a.md").sourceHash).toBe(page(before, "a.md").sourceHash);
      expect(page(after, "a.md").outputHash).not.toBe(page(before, "a.md").outputHash);
      expect(page(after, "c.md").outputHash).toBe(page(before, "c.md").outputHash);
    });

    it("handles an empty import and empty files", async () => {
      expect(await importFiles([])).toMatchObject({ pages: [], databases: [], attachments: [] });
      const b = await importFiles([f("e.md", ""), f("e.html", ""), f("e.csv", "")]);
      expect(b.pages).toHaveLength(2);
      for (const p of b.pages) expect(p.doc.content).toEqual([{ type: "paragraph", attrs: expect.anything() }]);
      expect(b.databases[0]!.columns).toEqual([]);
    });

    it("keeps paths that collide after normalization as distinct items, and reports them", async () => {
      const b = await importFiles([f("cafe\u0301.md", "a"), f("caf\u00e9.md", "b"), f("A.md", "c"), f("a.md", "d")]);
      expect(new Set(b.pages.map((p) => p.id)).size).toBe(4);
      const reasons = items(b, "path").map((i) => i.reason);
      expect(reasons).toContain("different paths normalize to the same name");
      expect(reasons).toContain("paths differ only by case");
    });

    it("resolves relative links safely", () => {
      expect(resolveRelative("a/b.md", "c.md")).toEqual({ path: "a/c.md", fragment: null });
      expect(resolveRelative("a/b.md", "../c.md#part")).toEqual({ path: "c.md", fragment: "#part" });
      expect(resolveRelative("a/b.md", "./my%20file.md?x=1")).toEqual({ path: "a/my file.md", fragment: "?x=1" });
      expect(resolveRelative("a/b.md", "..\\c.md")).toEqual({ path: "c.md", fragment: null });
      expect(resolveRelative("b.md", "100%.md")).toEqual({ path: "100%.md", fragment: null });
      expect(resolveRelative("a/b.md", "../../c.md")).toBeNull();
      expect(resolveRelative("a/b.md", "%2e%2e/%2e%2e/c.md")).toBeNull();
      expect(resolveRelative("a/b.md", "/etc/passwd")).toBeNull();
      expect(resolveRelative("a/b.md", "#only")).toBeNull();
      expect(resolveRelative("a/b.md", "..")).toEqual(null);
      expect(resolveRelative("a/b.md", "x%00y.md")).toBeNull();
    });

    it("handles links to itself and link cycles", async () => {
      const b = await importFiles([f("a.md", "# a\n\n[a](a.md)\n\n[b](b.md)\n"), f("b.md", "# b\n\n[a](a.md)\n")]);
      expect(b.pages).toHaveLength(2);
      for (const p of b.pages) expect(JSON.stringify(p.doc)).toContain("pageLink");
    });

    it("doesn't treat a Windows path or unknown scheme as a page", async () => {
      const b = await importFiles([f("a.md", "[w](C:/x.md) [t](tel:+1555) [g](//host/x)\n")]);
      const text = JSON.stringify(b.pages[0]!.doc);
      expect(text).toContain("tel:+1555");
      expect(text).not.toContain('"type":"link"');
    });

    it("reports encoding problems and reads UTF-16", async () => {
      const bad = await importFiles([{ path: "b.md", bytes: new Uint8Array([0x61, 0xff, 0x62]) }]);
      expect(items(bad, "encoding")[0]).toMatchObject({ outcome: "approximate" });
      const utf16 = parseJob({ path: "u.md", format: "markdown", bytes: new Uint8Array([0xff, 0xfe, 0x61, 0x00]) });
      expect(utf16.report.find((i) => i.construct === "encoding")).toMatchObject({ outcome: "exact", reason: "utf-16le" });
    });

    it("skips a file too large even for the fallback", async () => {
      const b = await importFiles([{ path: "h.html", bytes: new Uint8Array(LIMITS.htmlBytes + 1).fill(97) }]);
      expect(b.report.items.find((i) => i.construct === "file")).toMatchObject({ outcome: "skipped" });
      expect(b.pages[0]!.doc.content).toHaveLength(1);
      const csv = await importFiles([{ path: "h.csv", bytes: new Uint8Array(LIMITS.csvBytes + 1).fill(97) }]);
      expect(csv.report.items.find((i) => i.construct === "file")).toMatchObject({ outcome: "skipped" });
    }, 30_000);

    it("drops a page or table over its format's limit the same whether it was read or passed on by size", async () => {
      for (const [path, limit] of [["h.html", LIMITS.htmlBytes], ["h.csv", LIMITS.csvBytes], ["h.md", LIMITS.markdownBytes]] as const) {
        const unread = await importFiles([{ path, size: limit + 1 }]);
        const read = await importFiles([{ path, bytes: new Uint8Array(limit + 1).fill(97) }]);
        const fileItem = (r: typeof read) => r.report.items.find((i) => i.construct === "file");
        expect(fileItem(unread), path).toMatchObject({ outcome: "skipped" });
        expect({ ...fileItem(unread) }, path).toEqual({ ...fileItem(read) });
        expect(unread.pages.map((p) => p.title), path).toEqual(read.pages.map((p) => p.title));
      }
    }, 60_000);

    it("still counts a page or table within its limit that wasn't read as too large for the import", async () => {
      const b = await importFiles([{ path: "a.md", size: LIMITS.markdownBytes }]);
      expect(b.report.items.find((i) => i.construct === "file")).toMatchObject({ outcome: "skipped", reason: expect.stringMatching(/too large/i) });
      expect(b.pages).toEqual([]);
    });
  });
});
