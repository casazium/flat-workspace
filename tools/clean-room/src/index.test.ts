import { describe, expect, it } from "vitest";
import { scanFile } from "./index.ts";

const rules = (file: string, content: string) => scanFile(file, content).map((f) => f.rule);

describe("scanFile", () => {
  it("flags the Notion SDK in any package.json", () => {
    expect(rules("apps/server/package.json", '  "@notionhq/client": "^2.0.0"')).toEqual(["api"]);
  });

  it("flags Notion-named packages in the lockfile", () => {
    expect(rules("pnpm-lock.yaml", "  notion-to-md@3.1.0:")).toEqual(["dependency"]);
  });

  it("flags the API host anywhere, including docs", () => {
    expect(rules("docs/research/notes.md", "GET https://api.notion.com/v1/pages")).toEqual(["api"]);
  });

  it("flags the name in product code", () => {
    expect(rules("packages/import/src/read.ts", "// handle Notion ids in filenames")).toEqual(["name"]);
  });

  it("flags Notion-named files in product code", () => {
    expect(rules("packages/import/src/notion.ts", "export {}")).toEqual(["name"]);
  });

  it("allows the name in research and marketing", () => {
    expect(rules("docs/research/proposal-v3.md", "Notion Business costs $24 per member")).toEqual([]);
    expect(rules("apps-marketing.md", "Compare with Notion")).toEqual([]);
  });

  it("allows links to Notion's public pricing page in research", () => {
    expect(rules("docs/research/proposal-v3.md", "[pricing](https://www.notion.com/pricing)")).toEqual([]);
  });

  it("exempts its own source", () => {
    expect(rules("tools/clean-room/src/index.ts", "api.notion.com")).toEqual([]);
  });
});
