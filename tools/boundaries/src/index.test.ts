import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { checkFile, checkRepo, dependenciesIn, listRepoFiles, readerFor, report, RULES, specifiersIn, type Rule } from "./index.ts";

const specs = (file: string, content: string) => checkFile(file, content).map((v) => v.specifier);

describe("specifiersIn", () => {
  describe("positive", () => {
    it.each([
      ['import { Editor } from "@tiptap/core";', ["@tiptap/core"]],
      ["import type { Editor } from '@tiptap/core'", ["@tiptap/core"]],
      ['import "@tiptap/pm/view/style/prosemirror.css";', ["@tiptap/pm/view/style/prosemirror.css"]],
      ['const m = await import("@tiptap/core");', ["@tiptap/core"]],
      ['const m = require("@tiptap/core");', ["@tiptap/core"]],
      ['export * from "@tiptap/core";', ["@tiptap/core"]],
      ['export { Editor } from "@tiptap/core";', ["@tiptap/core"]],
    ])("finds the module in %s", (line, expected) => {
      expect(specifiersIn(line)).toEqual(expected);
    });
  });

  describe("negative", () => {
    it.each([['const s = "@tiptap/core";'], ["// see @tiptap/core docs"], ["const from = 1;"], [""]])("finds nothing in %j", (line) => {
      expect(specifiersIn(line)).toEqual([]);
    });
  });

  describe("edge cases", () => {
    it("finds several imports on one line, with any spacing and template quotes", () => {
      expect(specifiersIn('import a from"x";import b from  `y`; require( "z" )')).toEqual(["x", "y", "z"]);
    });

    it("doesn't match mismatched quotes", () => {
      expect(specifiersIn("import a from \"@tiptap/core';")).toEqual([]);
    });

    it("gives the same result on repeated calls (no regex state)", () => {
      const line = 'import a from "a"; import b from "b";';
      expect(specifiersIn(line)).toEqual(specifiersIn(line));
    });
  });
});

describe("dependenciesIn", () => {
  describe("positive", () => {
    it("lists every dependency field", () => {
      const pkg = JSON.stringify({
        dependencies: { a: "1" },
        devDependencies: { b: "1" },
        peerDependencies: { c: "1" },
        optionalDependencies: { d: "1" },
      });
      expect(dependenciesIn(pkg)).toEqual(["a", "b", "c", "d"]);
    });
  });

  describe("negative", () => {
    it("returns nothing for invalid JSON or non-object fields", () => {
      expect(dependenciesIn("{oops")).toEqual([]);
      expect(dependenciesIn(JSON.stringify({ dependencies: ["@tiptap/core"], devDependencies: null }))).toEqual([]);
    });
  });

  describe("edge cases", () => {
    it("returns nothing for an empty manifest, and ignores other fields that look like dependencies", () => {
      expect(dependenciesIn("{}")).toEqual([]);
      expect(dependenciesIn(JSON.stringify({ bundledDependencies: ["@tiptap/core"], name: "@tiptap/x" }))).toEqual([]);
    });
  });
});

describe("checkFile", () => {
  describe("positive", () => {
    it.each([["packages/editor/src/tiptap/mount.ts"], ["apps/web/src/App.tsx"], ["spikes/editor-bench/src/mount.ts"]])("allows the editor library in %s", (file) => {
      expect(checkFile(file, 'import { Editor } from "@tiptap/core";')).toEqual([]);
    });

    it("allows the editor wrapper's entry point in the web app and spikes", () => {
      expect(checkFile("apps/web/src/page/Editor.tsx", 'import { mountEditor } from "@workspace/editor/tiptap";')).toEqual([]);
      expect(checkFile("spikes/editor-bench/src/bench.ts", 'import { mountEditor } from "@workspace/editor/tiptap";')).toEqual([]);
    });

    it("allows other libraries anywhere", () => {
      expect(checkFile("packages/import/src/a.ts", 'import { unified } from "unified";\nimport * as Y from "yjs";')).toEqual([]);
    });

    it("allows the editor library in an allowed package's manifest", () => {
      expect(checkFile("packages/editor/package.json", JSON.stringify({ dependencies: { "@tiptap/core": "3" } }))).toEqual([]);
    });
  });

  describe("negative", () => {
    it("flags the editor library imported from storage, sync, import or export code", () => {
      for (const file of ["packages/schema/src/a.ts", "packages/import/src/a.ts", "apps/server/src/a.ts", "tools/x/src/a.ts"]) {
        expect(specs(file, 'import { Editor } from "@tiptap/core";'), file).toEqual(["@tiptap/core"]);
      }
    });

    it("flags the editor library in packages/editor outside its wrapper folder, so the main entry stays free of it", () => {
      expect(specs("packages/editor/src/yjs.ts", 'import { Editor } from "@tiptap/core";')).toEqual(["@tiptap/core"]);
      expect(specs("packages/editor/src/index.ts", 'export * from "@tiptap/core";')).toEqual(["@tiptap/core"]);
    });

    it("flags the editor wrapper's entry point anywhere outside the web app and spikes", () => {
      for (const file of ["apps/sync/src/server.ts", "apps/server/src/a.ts", "packages/import/src/a.ts", "packages/editor/src/index.ts"]) {
        expect(specs(file, 'import { mountEditor } from "@workspace/editor/tiptap";'), file).toEqual(["@workspace/editor/tiptap"]);
      }
    });

    it("reports the line, specifier and reason", () => {
      expect(checkFile("packages/export/src/a.ts", 'const x = 1;\nimport "@tiptap/pm/model";')).toEqual([
        { file: "packages/export/src/a.ts", line: 2, specifier: "@tiptap/pm/model", rule: "editor", why: RULES[0]!.why },
      ]);
    });

    it("flags the editor library declared in a disallowed package's manifest, on line 0", () => {
      expect(checkFile("packages/import/package.json", JSON.stringify({ devDependencies: { "@tiptap/core": "3" } }))).toEqual([
        { file: "packages/import/package.json", line: 0, specifier: "@tiptap/core", rule: "editor", why: RULES[0]!.why },
      ]);
    });

    it("flags dynamic import and require too", () => {
      expect(specs("apps/server/src/a.ts", 'await import("@tiptap/core"); require("@tiptap/pm/state");')).toEqual([
        "@tiptap/core",
        "@tiptap/pm/state",
      ]);
    });
  });

  describe("edge cases", () => {
    it("ignores non-code files such as docs and CSS", () => {
      expect(checkFile("docs/notes.md", 'import { Editor } from "@tiptap/core";')).toEqual([]);
      expect(checkFile("packages/import/src/a.css", '@import "@tiptap/core";')).toEqual([]);
    });

    it("checks every JS/TS extension", () => {
      for (const ext of ["ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"]) {
        expect(specs(`packages/import/src/a.${ext}`, 'import "@tiptap/core";'), ext).toEqual(["@tiptap/core"]);
      }
    });

    it("anchors the allowed folders exactly", () => {
      expect(specs("packages/editor-extras/src/a.ts", 'import "@tiptap/core";')).toEqual(["@tiptap/core"]);
      expect(specs("packages/schema/src/editor/a.ts", 'import "@tiptap/core";')).toEqual(["@tiptap/core"]);
      expect(specs("spikes/a.ts", 'import "@tiptap/core";')).toEqual(["@tiptap/core"]); // spikes/ needs a package folder
    });

    it("allows the main editor entry and its other subpaths anywhere", () => {
      expect(specs("apps/sync/src/a.ts", 'import { decodeDoc } from "@workspace/editor"; import "@workspace/editor/fixtures";')).toEqual([]);
      expect(specs("apps/sync/src/a.ts", 'import "@workspace/editor/tiptapx";')).toEqual([]);
    });

    it("doesn't confuse a similarly named package", () => {
      expect(specs("packages/import/src/a.ts", 'import "tiptap-markdown"; import "@tiptapx/core";')).toEqual([]);
    });

    it("reports each import on a line with several", () => {
      expect(specs("apps/server/a.ts", 'import "@tiptap/a"; import "@tiptap/b";')).toEqual(["@tiptap/a", "@tiptap/b"]);
    });

    it("applies custom rules, and every rule independently", () => {
      const rules: Rule[] = [
        { name: "one", packages: /^a$/, allowedIn: /^ok\//, why: "a" },
        { name: "two", packages: /^b$/, allowedIn: /^never$/, why: "b" },
      ];
      expect(checkFile("ok/x.ts", 'import "a"; import "b";', rules).map((v) => v.rule)).toEqual(["two"]);
      expect(checkFile("x.ts", 'import "a"; import "b";', rules).map((v) => v.rule)).toEqual(["one", "two"]);
      expect(checkFile("x.ts", 'import "a";', [])).toEqual([]);
    });

    it("exempts only its own source folder, not its manifest or a similarly named folder", () => {
      expect(checkFile("tools/boundaries/src/index.test.ts", 'import "@tiptap/core";')).toEqual([]);
      expect(specs("tools/boundaries/package.json", JSON.stringify({ dependencies: { "@tiptap/core": "3" } }))).toEqual(["@tiptap/core"]);
      expect(specs("tools/boundaries-old/src/a.ts", 'import "@tiptap/core";')).toEqual(["@tiptap/core"]);
    });

    it("handles an empty file and Windows line endings", () => {
      expect(checkFile("apps/server/a.ts", "")).toEqual([]);
      expect(checkFile("apps/server/a.ts", 'x\r\nimport "@tiptap/core";\r\n')[0]?.line).toBe(2);
    });
  });
});

describe("checkRepo, listRepoFiles, readerFor and report", () => {
  describe("positive", () => {
    it("passes this repository", () => {
      const { root, files } = listRepoFiles();
      expect(checkRepo(files, readerFor(root))).toEqual([]);
      expect(files).toContain("tools/boundaries/src/index.ts");
    });

    it("reports success with a file count", () => {
      expect(report(3, [])).toEqual({ code: 0, out: ["boundaries: 3 files, no import crosses a boundary."], err: [] });
    });
  });

  describe("negative", () => {
    it("fails and lists every violation", () => {
      const files: Record<string, string> = { "apps/server/a.ts": 'import "@tiptap/core";', "packages/editor/src/tiptap/b.ts": 'import "@tiptap/core";' };
      const violations = checkRepo(Object.keys(files), (p) => files[p]);
      const r = report(2, violations);
      expect(r.code).toBe(1);
      expect(r.err).toEqual([
        "boundaries: 1 violation(s):",
        `  apps/server/a.ts:1  @tiptap/core  (${RULES[0]!.why})`,
        "The rule is in CLAUDE.md: the document format is ours, not the editor's.",
      ]);
    });

    it("throws outside a git repository", () => {
      expect(() => listRepoFiles(mkdtempSync(join(tmpdir(), "not-a-repo-")))).toThrow();
    });

    it("reads a missing file as undefined", () => {
      expect(readerFor(tmpdir())("definitely-not-here.ts")).toBeUndefined();
    });
  });

  describe("edge cases", () => {
    it("skips files deleted after listing, and passes an empty repository", () => {
      expect(checkRepo(["gone.ts"], () => undefined)).toEqual([]);
      expect(checkRepo([], () => undefined)).toEqual([]);
    });

    it("splits git output on NUL and keeps names with spaces", () => {
      const exec = vi.fn((_c: string, args: string[]) => (args[0] === "rev-parse" ? "/r\n" : "a b.ts\0c.ts\0"));
      expect(listRepoFiles("/r/x", exec)).toEqual({ root: "/r", files: ["a b.ts", "c.ts"] });
    });

    it("reads an empty file as an empty string", () => {
      const dir = mkdtempSync(join(tmpdir(), "bounds-"));
      writeFileSync(join(dir, "e.ts"), "");
      expect(readerFor(dir)("e.ts")).toBe("");
    });
  });
});
