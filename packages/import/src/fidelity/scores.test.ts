import { describe, expect, it } from "vitest";
import type { ReportItem } from "../types.ts";
import { formatOfFile, scoresByFormat } from "./scores.ts";

const item = (file: string, construct: string, outcome: ReportItem["outcome"], count = 1): ReportItem => ({ file, construct, outcome, count, sampleLines: [] });

describe("positive", () => {
  it("scores each format over its own files, by extension", () => {
    const scores = scoresByFormat([item("a.md", "paragraph", "exact", 3), item("a.md", "table", "approximate"), item("b.html", "image", "skipped"), item("t.csv", "column:text", "exact")]);
    // Markdown: paragraph 1 and table 0.5, averaged over constructs.
    expect(scores).toEqual({ markdown: 0.75, html: 0, csv: 1 });
  });
});

describe("negative", () => {
  it("leaves out files of other kinds, and gives null for a format with no files", () => {
    const scores = scoresByFormat([item("pic.png", "attachment", "exact"), item("x.md", "paragraph", "failed")]);
    expect(scores).toEqual({ markdown: 0, html: null, csv: null });
  });
});

describe("edge cases", () => {
  it("scores nothing as nothing, and reads extensions case-insensitively, .htm and .tsv included", () => {
    expect(scoresByFormat([])).toEqual({ markdown: null, html: null, csv: null });
    expect([formatOfFile("A.MD"), formatOfFile("p.htm"), formatOfFile("t.tsv"), formatOfFile("x.markdown"), formatOfFile("noext")]).toEqual(["markdown", "html", "csv", "markdown", "other"]);
    expect(scoresByFormat([item("A.MD", "paragraph", "exact")]).markdown).toBe(1);
  });
});
