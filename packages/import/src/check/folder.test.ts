import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LIMITS } from "../limits.ts";
import { parseArgs, run, USAGE, type Io } from "./cli.ts";
import { readFolder } from "./folder.ts";

const dirs: string[] = [];
function folder(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "import-check-"));
  dirs.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function io(): Io & { stdout: string; stderr: string } {
  const capture = { stdout: "", stderr: "", today: () => "2026-11-25" } as Io & { stdout: string; stderr: string };
  capture.out = (text) => (capture.stdout += text);
  capture.err = (text) => (capture.stderr += text);
  return capture;
}

describe("reading an export folder and running the check", () => {
  describe("positive", () => {
    it("reads every file with forward-slash paths relative to the folder, a folder's files before its subfolders, in name order", () => {
      const root = folder({ "b.md": "# B", "a/c.csv": "x\n1\n", "a/d/e.html": "<p>e</p>", "a/z.md": "z" });
      expect(readFolder(root).input.map((f) => f.path)).toEqual(["b.md", "a/c.csv", "a/z.md", "a/d/e.html"]);
      expect(new TextDecoder().decode(readFolder(root).input[0]!.bytes)).toBe("# B");
    });

    it("prints the report, and writes it to a file when asked", async () => {
      const root = folder({ "page.md": "# Hello\n\nText." });
      const printed = io();
      expect(await run([root], printed)).toBe(0);
      expect(printed.stdout).toContain("# Import check\n\nChecked 2026-11-25");
      expect(printed.stdout).toContain("- 1 page, 0 tables and 0 other files found, in 0 folders.");
      const out = join(root, "report.md");
      const saved = io();
      expect(await run(["--out", out, root, "--details"], saved)).toBe(0);
      expect(saved.stdout).toBe(`Wrote ${out}\n`);
    });
  });

  describe("negative", () => {
    it("explains a missing folder, a file, or wrong arguments", async () => {
      const root = folder({ "page.md": "x" });
      for (const args of [[], [root, root], ["--out"], [root, "--out"], [root, "--out", "--details"], [root, "--out="], [root, "--detials"], [root, "-x", "--verbose"]]) {
        const capture = io();
        expect(await run(args, capture), args.join(" ")).toBe(2);
        expect(capture.stderr, args.join(" ")).toContain(USAGE);
      }
      const missing = io();
      expect(await run([join(root, "nope")], missing)).toBe(2);
      expect(missing.stderr).toContain("Unzip the export first");
      const file = io();
      expect(await run([join(root, "page.md")], file)).toBe(2);
    });

    it("says there's nothing to check in an empty folder, or one of only system files", async () => {
      const empty = io();
      expect(await run([folder({})], empty)).toBe(1);
      expect(empty.stderr).toMatch(/^No files to check in .*\.\n$/);
      const system = io();
      expect(await run([folder({ ".DS_Store": "x", "__MACOSX/._a.md": "x" })], system)).toBe(1);
      expect(system.stderr).toContain("(2 ignored)");
    });
  });

  describe("edge cases", () => {
    it("leaves out operating-system files and never follows links", () => {
      const root = folder({ "a.md": "# A", ".DS_Store": "x", "Thumbs.db": "x", "DESKTOP.INI": "x", "notes/._a.md": "x", "__MACOSX/notes/._a.md": "x" });
      symlinkSync(join(root, "a.md"), join(root, "link.md"));
      const { input, ignored } = readFolder(root);
      expect(input.map((f) => f.path)).toEqual(["a.md"]);
      expect(ignored.map((i) => `${i.why}: ${i.path}`).sort()).toEqual(["link: link.md", "system file: .DS_Store", "system file: DESKTOP.INI", "system file: Thumbs.db", "system file: __MACOSX", "system file: notes/._a.md"]);
    });

    it("reads one file past the import's limit, so the importer reports the overflow, and no more", () => {
      const files: Record<string, string> = {};
      for (let i = 0; i < LIMITS.files + 3; i++) files[`f${String(i).padStart(5, "0")}.md`] = "x";
      const { input, truncated } = readFolder(folder(files));
      expect(input).toHaveLength(LIMITS.files + 1);
      expect(truncated).toBe(true);
    }, 60_000);

    it("counts ignored entries by kind, and lists them only with details", async () => {
      const root = folder({ "a.md": "# A", ".DS_Store": "x", "Thumbs.db": "x" });
      symlinkSync(join(root, "a.md"), join(root, "b.md"));
      const capture = io();
      expect(await run([root], capture)).toBe(0);
      expect(capture.stdout.endsWith("## Ignored\n\nLeft out of the check: 2 system files, 1 link.\n")).toBe(true);
      const detailed = io();
      expect(await run([root, "--details"], detailed)).toBe(0);
      expect(detailed.stdout).toContain("- \\.DS\\_Store (system file)\n- Thumbs\\.db (system file)\n- b\\.md (link)\n");
    });

    it("reads --out=path like --out path, and refuses unknown options", () => {
      expect(parseArgs(["x", "--out=r.md"])).toEqual({ folder: "x", out: "r.md", details: false });
      expect(parseArgs(["--details", "x", "--out", "r.md"])).toEqual({ folder: "x", out: "r.md", details: true });
      expect(parseArgs(["x", "--outfile=r.md"])).toBe("unknown option --outfile=r.md");
      expect(parseArgs([])).toBe("give the export folder to check");
      expect(parseArgs(["a", "b"])).toBe("give one export folder");
    });

    it("stops with a one-line message, not a stack trace, when it can't write the report", async () => {
      const root = folder({ "a.md": "# A" });
      const capture = io();
      expect(await run([root, "--out", join(root, "missing", "r.md")], capture)).toBe(1);
      expect(capture.stderr).toMatch(/^The check stopped: ENOENT[^\n]*\n$/);
    });

    it("lists a file larger than a whole import, a pipe and a ._ folder without reading them", () => {
      const root = folder({ "a.md": "# A", "._meta/b.md": "x", "big.csv": "" });
      // Sparse: no space is used, but the size says more than a whole import.
      truncateSync(join(root, "big.csv"), LIMITS.totalBytes + 1);
      execFileSync("mkfifo", [join(root, "pipe")]);
      const { input, ignored } = readFolder(root);
      expect(input.map((f) => f.path)).toEqual(["a.md"]);
      expect(ignored).toEqual([
        { path: "._meta", why: "system file" },
        { path: "big.csv", why: "too large" },
        { path: "pipe", why: "not a file" },
      ]);
    });
  });
});
