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

    it("does not treat a top-level folder that merely starts with apps as product code", () => {
      expect(rules("apps-marketing.md", "Compare with Notion")).toEqual([]);
    });

    it("returns nothing for an empty file", () => {
      expect(scanFile("packages/x/src/a.ts", "")).toEqual([]);
    });
  });

  describe("negative", () => {
    it("flags the Notion SDK in any package.json", () => {
      expect(rules("apps/server/package.json", '  "@notionhq/client": "^2.0.0"')).toEqual(["api"]);
    });

    it("flags Notion-named packages in the lockfile", () => {
      expect(rules("pnpm-lock.yaml", "  notion-to-md@3.1.0:")).toEqual(["dependency"]);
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
});
