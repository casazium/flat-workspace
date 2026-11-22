import { mkdtempSync } from "node:fs";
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
});
