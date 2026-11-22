import { describe, expect, it } from "vitest";
import { scanFile } from "./index.ts";

const rules = (file: string, content: string) => scanFile(file, content).map((f) => f.rule);

describe("scanFile", () => {
  describe("positive", () => {
    it("allows the name in research and marketing", () => {
      expect(rules("docs/research/proposal-v3.md", "Notion Business costs $24 per member")).toEqual([]);
      expect(rules("marketing/compare.md", "Compare with Notion")).toEqual([]);
    });

    it("allows links to Notion's public pages in research", () => {
      expect(rules("docs/research/proposal-v3.md", "[pricing](https://www.notion.com/pricing)")).toEqual([]);
      expect(rules("docs/research/proposal-v3.md", "[MCP](https://developers.notion.com/docs/mcp)")).toEqual([]);
    });

    it("allows clean product code and manifests", () => {
      expect(rules("packages/import/src/markdown.ts", "export const read = () => {};")).toEqual([]);
      expect(rules("packages/import/package.json", '  "remark": "^15.0.0"')).toEqual([]);
    });

    it("exempts its own source", () => {
      expect(rules("tools/clean-room/src/index.ts", "api.notion.com @notionhq notion")).toEqual([]);
    });

    it("scans its own clean manifest without findings", () => {
      expect(rules("tools/clean-room/package.json", '    "vitest": "^3.2.0"')).toEqual([]);
    });

    it("does not treat a top-level folder that merely starts with apps as product code", () => {
      expect(rules("apps-marketing.md", "Compare with Notion")).toEqual([]);
    });

  });

  describe("negative", () => {
    it("flags the Notion SDK in any package.json", () => {
      expect(rules("apps/server/package.json", '  "@notionhq/client": "^2.0.0"')).toEqual(["api"]);
    });

    it("flags Notion-named packages in the lockfile", () => {
      expect(rules("pnpm-lock.yaml", "  notion-to-md@3.1.0:")).toEqual(["dependency"]);
    });

    it("flags the Notion SDK in the clean-room tool's own package.json", () => {
      expect(scanFile("tools/clean-room/package.json", '    "@notionhq/client": "^2.0.0"')).toEqual([
        { file: "tools/clean-room/package.json", line: 1, rule: "api", text: '"@notionhq/client": "^2.0.0"' },
      ]);
      expect(rules("tools/clean-room/package.json", '    "notion-to-md": "^3.0.0"')).toEqual(["dependency"]);
    });

    it("flags Notion-named packages in a root package.json", () => {
      expect(rules("package.json", '    "react-notion-x": "^7.0.0"')).toEqual(["dependency"]);
    });

    it("flags the API host anywhere, including docs", () => {
      expect(rules("docs/research/notes.md", "GET https://api.notion.com/v1/pages")).toEqual(["api"]);
    });

    it("flags the name in product code, case-insensitively", () => {
      expect(rules("packages/import/src/read.ts", "// handle Notion ids in filenames")).toEqual(["name"]);
      expect(rules("apps/web/src/a.ts", "const NOTION = 1")).toEqual(["name"]);
    });

    it("flags Notion-named files in product code", () => {
      expect(rules("packages/import/src/notion.ts", "export {}")).toEqual(["name"]);
    });

    it("reports the line number and trimmed text of each finding", () => {
      expect(scanFile("apps/web/src/a.ts", "ok\n  // Notion here  \nok")).toEqual([
        { file: "apps/web/src/a.ts", line: 2, rule: "name", text: "// Notion here" },
      ]);
    });

    it("reports one finding per line, preferring the api rule", () => {
      expect(rules("packages/a/package.json", '"@notionhq/client" and notion')).toEqual(["api"]);
    });
  });

  describe("edge cases", () => {
    it("returns nothing for an empty file", () => {
      expect(scanFile("packages/x/src/a.ts", "")).toEqual([]);
    });

    it("strips the \\r of Windows CRLF line endings from the reported text and keeps line numbers", () => {
      expect(scanFile("apps/web/src/a.ts", "ok\r\n// Notion\r\nok\r\n")).toEqual([
        { file: "apps/web/src/a.ts", line: 2, rule: "name", text: "// Notion" },
      ]);
    });

    it("returns nothing for a product file that holds only newlines", () => {
      expect(scanFile("packages/x/src/a.ts", "\n\n\n")).toEqual([]);
      expect(scanFile("packages/x/src/a.ts", "\r\n\r\n")).toEqual([]);
    });

    it("does not see the name when it is split across lines (lines are scanned one at a time)", () => {
      expect(rules("apps/web/src/a.ts", "const a = 'Not\nion';")).toEqual([]);
      expect(rules("docs/research/x.md", "api.notion\n.com")).toEqual([]);
    });

    it("flags an uppercase API host and SDK scope, even in docs", () => {
      expect(rules("docs/research/notes.md", "GET HTTPS://API.NOTION.COM/v1/pages")).toEqual(["api"]);
      expect(rules("docs/research/notes.md", "import '@NotionHQ/client'")).toEqual(["api"]);
    });

    it("flags a product path with a Notion-named folder, reporting the path on line 0", () => {
      expect(scanFile("apps/web/notion/x.ts", "export {}")).toEqual([
        { file: "apps/web/notion/x.ts", line: 0, rule: "name", text: "apps/web/notion/x.ts" },
      ]);
    });

    it("reports content findings before the line-0 file-name finding", () => {
      expect(scanFile("packages/a/Notion.ts", "// NOTION")).toEqual([
        { file: "packages/a/Notion.ts", line: 1, rule: "name", text: "// NOTION" },
        { file: "packages/a/Notion.ts", line: 0, rule: "name", text: "packages/a/Notion.ts" },
      ]);
    });

    it("reports one finding for a line that names Notion several times", () => {
      expect(rules("apps/web/src/a.ts", "Notion notion NOTION")).toEqual(["name"]);
    });

    it("reports the right line number on the last of 10,000 lines and ignores a trailing newline", () => {
      const content = `${"ok\n".repeat(9_999)}// Notion\n`;
      expect(scanFile("apps/a.ts", content)).toEqual([{ file: "apps/a.ts", line: 10_000, rule: "name", text: "// Notion" }]);
    });

    it("keeps the full trimmed text of a very long line", () => {
      const text = `${"x".repeat(100_000)} notion`;
      const [finding] = scanFile("packages/a/src/a.ts", `   ${text}   `);
      expect(finding?.text).toBe(text);
      expect(finding?.text.length).toBe(100_007);
    });

    it("strips a UTF-8 BOM and non-breaking spaces from the reported text", () => {
      expect(scanFile("apps/a.ts", "﻿ // Notion ")[0]?.text).toBe("// Notion");
    });

    it("does not match fullwidth or accented lookalikes of the name", () => {
      // Regexes compare code units; there is no Unicode normalization, so homoglyphs slip through.
      expect(rules("apps/web/src/a.ts", "// Ｎｏｔｉｏｎ")).toEqual([]);
      expect(rules("apps/web/src/a.ts", "// Nötion")).toEqual([]);
    });

    it("requires a word boundary after @notionhq but not around the host", () => {
      expect(rules("docs/research/x.md", "@notionhqx/client")).toEqual([]);
      expect(rules("docs/research/x.md", "https://api.notion.company/")).toEqual(["api"]);
      expect(rules("docs/research/x.md", "https://api.notion.co/")).toEqual([]);
    });

    it("matches manifests only by exact basename", () => {
      expect(rules("apps-x/mypackage.json", '"notion-x": "1"')).toEqual([]);
      expect(rules("docs/package.json.bak", '"notion-x": "1"')).toEqual([]);
      expect(rules("docs/deep/nested/pnpm-lock.yaml", "notion-x@1.0.0:")).toEqual(["dependency"]);
    });

    it("prefers the dependency rule over the name rule for a manifest inside product code", () => {
      expect(rules("apps/web/package.json", '"react-notion": "1"')).toEqual(["dependency"]);
    });

    // KNOWN LIMITATION: any manifest line naming Notion is labelled "dependency", even a description.
    // Acceptable: the line is still reported (fail-closed); only the rule label is imprecise.
    it("labels a package.json description that mentions the name as a dependency", () => {
      expect(rules("package.json", '  "description": "An alternative to Notion",')).toEqual(["dependency"]);
    });

    it("exempts only files under tools/clean-room/src/, not other files of the package", () => {
      expect(rules("tools/clean-room/src/run.test.ts", "api.notion.com")).toEqual([]);
      expect(rules("tools/clean-room/src/deep/x.ts", "@notionhq")).toEqual([]);
      expect(rules("tools/clean-room/README.md", "see api.notion.com")).toEqual(["api"]);
      expect(rules("tools/clean-room/src", "api.notion.com")).toEqual(["api"]);
      expect(rules("tools/clean-room/srcx/a.ts", "api.notion.com")).toEqual(["api"]);
    });

    it("anchors the exemption to the tools/clean-room/ folder exactly", () => {
      expect(rules("tools/clean-room-legacy/a.ts", "api.notion.com")).toEqual(["api"]);
      expect(rules("packages/tools/clean-room/a.ts", "// notion")).toEqual(["name"]);
    });

    it("treats only lowercase, forward-slash, repo-relative paths as product code", () => {
      // git always reports paths this way, so these forms never reach scanFile from scanRepo.
      expect(rules("./apps/web/a.ts", "// Notion")).toEqual([]);
      expect(rules("Apps/web/a.ts", "// Notion")).toEqual([]);
      expect(rules("apps\\web\\a.ts", "// Notion")).toEqual([]);
      expect(rules("apps/a.ts", "// Notion")).toEqual(["name"]);
    });

    it("returns the same findings when called repeatedly (no regex lastIndex state)", () => {
      const first = scanFile("apps/a.ts", "Notion\nNotion");
      expect(scanFile("apps/a.ts", "Notion\nNotion")).toEqual(first);
      expect(first.map((f) => f.line)).toEqual([1, 2]);
    });
  });
});
