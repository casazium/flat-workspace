import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { listRepoFiles, readIfPresent, report, scanRepo } from "./run.ts";

const buffers: Record<string, Buffer> = {
  "/r/README.md": Buffer.from("Compare with Notion"),
  "/r/packages/a/src/x.ts": Buffer.from("export const x = 1;"),
  "/r/packages/a/src/bad.ts": Buffer.from("// Notion"),
  "/r/packages/a/src/logo.png": Buffer.from([0x89, 0x50, 0x00, 0x4e]),
  "/r/packages/a/src/notion.png": Buffer.from([0x89, 0x00]),
};
const read = (path: string) => buffers[path];

describe("listRepoFiles", () => {
  describe("positive", () => {
    it("lists this repository's files from its root", () => {
      const { root, files } = listRepoFiles();
      expect(root.endsWith("flat-workspace")).toBe(true);
      expect(files).toContain("CLAUDE.md");
      expect(files).toContain("tools/clean-room/src/run.ts");
      expect(files.some((f) => f.startsWith("node_modules/"))).toBe(false);
    });

    it("splits NUL-separated git output and drops the trailing empty entry", () => {
      const exec = vi.fn((_cmd: string, args: string[]) => (args[0] === "rev-parse" ? "/r\n" : "a.ts\0b/c.ts\0"));
      expect(listRepoFiles("/r/sub", exec)).toEqual({ root: "/r", files: ["a.ts", "b/c.ts"] });
      expect(exec).toHaveBeenLastCalledWith("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], "/r");
    });
  });

  describe("negative", () => {
    it("throws outside a git repository", () => {
      expect(() => listRepoFiles(mkdtempSync(join(tmpdir(), "not-a-repo-")))).toThrow();
    });

    it("returns no files for an empty repository", () => {
      const exec = (_cmd: string, args: string[]) => (args[0] === "rev-parse" ? "/r" : "");
      expect(listRepoFiles("/r", exec).files).toEqual([]);
    });
  });

  describe("edge cases", () => {
    const fake = (listing: string, root = "/r\n") => vi.fn((_cmd: string, args: string[]) => (args[0] === "rev-parse" ? root : listing));

    it("returns exactly one file for a one-entry listing without a trailing NUL", () => {
      expect(listRepoFiles("/r", fake("only.ts")).files).toEqual(["only.ts"]);
    });

    it("drops empty entries from consecutive or lone NULs", () => {
      expect(listRepoFiles("/r", fake("\0")).files).toEqual([]);
      expect(listRepoFiles("/r", fake("a.ts\0\0b.ts\0")).files).toEqual(["a.ts", "b.ts"]);
    });

    it("keeps spaces, newlines and Unicode inside file names, since -z output is not quoted", () => {
      expect(listRepoFiles("/r", fake(" lead.ts\0a b.ts\0line\nbreak.ts\0docs/日本語 ✓.md\0")).files).toEqual([
        " lead.ts",
        "a b.ts",
        "line\nbreak.ts",
        "docs/日本語 ✓.md",
      ]);
    });

    it("trims CRLF and spaces around the root before using it as the cwd", () => {
      const exec = fake("a.ts\0", "  /r/with space \r\n");
      expect(listRepoFiles("/r/x", exec).root).toBe("/r/with space");
      expect(exec).toHaveBeenNthCalledWith(1, "git", ["rev-parse", "--show-toplevel"], "/r/x");
      expect(exec).toHaveBeenNthCalledWith(2, "git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], "/r/with space");
    });

    it("defaults the cwd to process.cwd() when it is undefined", () => {
      const exec = fake("");
      listRepoFiles(undefined, exec);
      expect(exec).toHaveBeenNthCalledWith(1, "git", ["rev-parse", "--show-toplevel"], process.cwd());
    });

    it("propagates a failure of the second git call after the first succeeded", () => {
      const exec = vi.fn((_cmd: string, args: string[]) => {
        if (args[0] === "rev-parse") return "/r";
        throw new Error("ls-files failed");
      });
      expect(() => listRepoFiles("/r", exec)).toThrow("ls-files failed");
      expect(exec).toHaveBeenCalledTimes(2);
    });

    it("returns independent results on repeated calls", () => {
      const exec = fake("a.ts\0");
      const first = listRepoFiles("/r", exec);
      first.files.push("mutated.ts");
      expect(listRepoFiles("/r", exec).files).toEqual(["a.ts"]);
      expect(exec).toHaveBeenCalledTimes(4);
    });
  });
});

describe("readIfPresent", () => {
  describe("positive", () => {
    it("reads an existing file", () => {
      expect(readIfPresent(new URL("./run.ts", import.meta.url).pathname)?.length).toBeGreaterThan(0);
    });
  });

  describe("negative", () => {
    it("returns undefined for a missing file", () => {
      expect(readIfPresent("/definitely/not/here.txt")).toBeUndefined();
    });
  });

  describe("edge cases", () => {
    const dir = mkdtempSync(join(tmpdir(), "clean-room-read-"));

    it("returns an empty buffer, not undefined, for an empty file", () => {
      const path = join(dir, "empty.txt");
      writeFileSync(path, "");
      const buf = readIfPresent(path);
      expect(buf).toBeInstanceOf(Buffer);
      expect(buf?.length).toBe(0);
    });

    it("returns undefined for a directory and for an empty path", () => {
      expect(readIfPresent(dir)).toBeUndefined();
      expect(readIfPresent("")).toBeUndefined();
    });

    it("reads a file with spaces and Unicode in its name, byte for byte", () => {
      const path = join(dir, "naïve ✓ file.txt");
      writeFileSync(path, "héllo");
      expect(readIfPresent(path)?.equals(Buffer.from("héllo", "utf8"))).toBe(true);
      expect(readIfPresent(path)?.length).toBe(6);
    });

    it("sees a file disappear between two reads", () => {
      const path = join(dir, "gone-later.txt");
      writeFileSync(path, "x");
      expect(readIfPresent(path)?.toString()).toBe("x");
      rmSync(path);
      expect(readIfPresent(path)).toBeUndefined();
    });
  });
});

describe("scanRepo", () => {
  describe("positive", () => {
    it("finds nothing in clean files and allows the name outside product code", () => {
      expect(scanRepo("/r", ["README.md", "packages/a/src/x.ts", "packages/a/src/logo.png"], read)).toEqual([]);
    });

    it("skips files that were deleted but are still listed", () => {
      expect(scanRepo("/r", ["gone.ts"], read)).toEqual([]);
    });
  });

  describe("negative", () => {
    it("flags the name in product code", () => {
      expect(scanRepo("/r", ["packages/a/src/bad.ts"], read)).toMatchObject([{ rule: "name", line: 1 }]);
    });

    it("checks only the path of binary files", () => {
      expect(scanRepo("/r", ["packages/a/src/notion.png"], read)).toMatchObject([{ rule: "name", line: 0 }]);
    });
  });

  describe("edge cases", () => {
    it("returns nothing for an empty file list without reading anything", () => {
      const spy = vi.fn(read);
      expect(scanRepo("/r", [], spy)).toEqual([]);
      expect(spy).not.toHaveBeenCalled();
    });

    it("joins root and file with a single slash, doubling it when the root ends in one", () => {
      const spy = vi.fn((_path: string): Buffer | undefined => undefined);
      scanRepo("/r/", ["a.ts"], spy);
      scanRepo("", ["a.ts"], spy);
      expect(spy.mock.calls).toEqual([["/r//a.ts"], ["/a.ts"]]);
    });

    it("checks the path of an empty Notion-named file in product code", () => {
      expect(scanRepo("/r", ["apps/notion.ts"], () => Buffer.alloc(0))).toEqual([
        { file: "apps/notion.ts", line: 0, rule: "name", text: "apps/notion.ts" },
      ]);
    });

    // KNOWN LIMITATION: one NUL byte makes a file "binary", so UTF-16 text is never scanned for content.
    // Acceptable: the repo's sources are UTF-8, and the path of a binary file is still checked.
    it("treats a UTF-16 text file as binary and skips its content", () => {
      const utf16 = Buffer.from("fetch('https://api.notion.com')", "utf16le");
      expect(scanRepo("/r", ["docs/x.md"], () => utf16)).toEqual([]);
    });

    it("scans text whose only non-UTF-8 bytes are invalid (no NUL), using replacement characters", () => {
      const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(" // Notion")]);
      expect(scanRepo("/r", ["apps/a.ts"], () => buf)).toEqual([
        { file: "apps/a.ts", line: 1, rule: "name", text: "\uFFFD\uFFFD // Notion" },
      ]);
    });

    it("reports a file listed twice twice, in list order across files", () => {
      const files = ["packages/a/src/bad.ts", "packages/a/src/notion.png", "packages/a/src/bad.ts"];
      expect(scanRepo("/r", files, read).map((f) => `${f.file}:${f.line}`)).toEqual([
        "packages/a/src/bad.ts:1",
        "packages/a/src/notion.png:0",
        "packages/a/src/bad.ts:1",
      ]);
    });

    it("stops at a reader that throws instead of returning undefined", () => {
      const boom = () => {
        throw new Error("EACCES");
      };
      expect(() => scanRepo("/r", ["a.ts"], boom)).toThrow("EACCES");
    });
  });
});

describe("report", () => {
  describe("positive", () => {
    it("passes with a file count when there are no findings", () => {
      expect(report(3, [])).toEqual({ code: 0, out: ["clean-room: 3 files, no Notion technology found."], err: [] });
    });
  });

  describe("negative", () => {
    it("fails and lists findings, truncating long lines", () => {
      const long = "x".repeat(200);
      const result = report(1, [{ file: "apps/a.ts", line: 4, rule: "name", text: long }]);
      expect(result.code).toBe(1);
      expect(result.err[0]).toBe("clean-room: 1 finding(s):");
      expect(result.err[1]).toContain("apps/a.ts:4");
      expect(result.err[1]?.endsWith("x".repeat(120))).toBe(true);
      expect(result.err[1]).not.toContain("x".repeat(121));
    });
  });

  describe("edge cases", () => {
    const finding = (text: string, rule: "dependency" | "api" | "name" = "name") => ({ file: "apps/a.ts", line: 4, rule, text });

    it("passes with zero files", () => {
      expect(report(0, [])).toEqual({ code: 0, out: ["clean-room: 0 files, no Notion technology found."], err: [] });
    });

    it("formats one finding exactly, padding the rule to ten columns", () => {
      expect(report(1, [finding("// Notion", "api")]).err).toEqual([
        "clean-room: 1 finding(s):",
        "  api        apps/a.ts:4  // Notion",
        "The rule is in CLAUDE.md: no Notion technology, and no Notion names in apps/ or packages/.",
      ]);
    });

    it("leaves no padding gap for the ten-letter dependency rule beyond the separator", () => {
      expect(report(1, [finding("x", "dependency")]).err[1]).toBe("  dependency apps/a.ts:4  x");
    });

    it("keeps text of exactly 120 characters and cuts at 121", () => {
      expect(report(1, [finding("y".repeat(120))]).err[1]).toBe(`  name       apps/a.ts:4  ${"y".repeat(120)}`);
      expect(report(1, [finding("y".repeat(121))]).err[1]).toBe(`  name       apps/a.ts:4  ${"y".repeat(120)}`);
    });

    // KNOWN LIMITATION: truncation counts UTF-16 code units, so an emoji at the cut can become a lone surrogate.
    // Acceptable: it only affects the display of an already-reported finding, never detection.
    it("splits a surrogate pair that straddles the 120-unit cut", () => {
      const line = report(1, [finding(`${"a".repeat(119)}😀`)]).err[1] ?? "";
      expect(line.endsWith(`${"a".repeat(119)}\uD83D`)).toBe(true);
    });

    it("prints an empty text and reports the line-0 path finding", () => {
      expect(report(1, [{ file: "apps/notion.ts", line: 0, rule: "name", text: "" }]).err[1]).toBe("  name       apps/notion.ts:0  ");
    });

    it("lists every finding in order and counts them, regardless of the file count", () => {
      const result = report(0, [finding("1"), finding("2"), finding("3")]);
      expect(result.err[0]).toBe("clean-room: 3 finding(s):");
      expect(result.err.slice(1, 4).map((l) => l.at(-1))).toEqual(["1", "2", "3"]);
      expect(result.err).toHaveLength(5);
    });

    it("returns fresh arrays on repeated calls", () => {
      const a = report(1, [finding("x")]);
      a.err.push("mutated");
      expect(report(1, [finding("x")]).err).toHaveLength(3);
    });
  });
});
