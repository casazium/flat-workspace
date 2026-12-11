import { describe, expect, it } from "vitest";
import { escapeInline, fence, percentExact, toMarkdown } from "./markdown.ts";
import type { CheckReport } from "./report.ts";

/** A report written by hand, and below it the Markdown expected for it, also by hand. */
const REPORT: CheckReport = {
  summary: { readerVersion: "3", pages: 2, folders: 1, databases: [{ name: "Leads", path: "Leads.csv", rows: 1, columns: 2 }], attachments: 1, outcomes: { exact: 6, approximate: 2, skipped: 1, failed: 1 }, exactShare: 0.6 },
  changes: [
    { outcome: "skipped", constructs: ["style"], label: "styles", plain: "An element with no content of its own (such as a script or style) was left out.", details: ["not stored"], count: 1, files: ["a.html"], samples: [], excerpts: [] },
    { outcome: "approximate", constructs: ["html"], label: "embedded HTML", plain: "HTML inside a Markdown page was kept as text.", details: ["raw HTML kept as text"], count: 2, files: ["notes/b.md"], samples: [{ file: "notes/b.md", lines: [3, 9] }], excerpts: ["<div>`x`</div>"] },
  ],
  databases: [{ name: "Leads", path: "Leads.csv", columns: [{ name: "Name", type: "text", confidence: "certain", candidates: ["text"], note: null }, { name: "Won", type: "checkbox", confidence: "needs-confirmation", candidates: ["checkbox", "number"], note: "1 and 0" }] }],
  exact: [{ constructs: ["paragraph"], label: "paragraphs", count: 6 }],
};

const EXPECTED = `# Import check

Checked 2026-11-25, reader version 3. Nothing was imported or stored.

## Summary

- 2 pages, 1 table and 1 other file found, in 1 folder.
- 60% of what we found carries over exactly.
- 2 things change a little, 1 is left out, and 1 couldn't be read.

## What changes

### Left out

- **styles** (1): An element with no content of its own (such as a script or style) was left out.

### Changed

- **embedded HTML** (2): HTML inside a Markdown page was kept as text.

## Tables

### Table 1 (1 row)

| Column | Read as | Sure? |
| --- | --- | --- |
| Column 1 | text | yes |
| Column 2 | checkbox | check: could also be number |

## Carries over exactly

- paragraphs: 6

File, table and column names and excerpts are left out of this report. Run with \`--details\` to include them.
`;

describe("the import check report as Markdown", () => {
  describe("positive", () => {
    it("matches the hand-written report, leaving out file names and excerpts by default", () => {
      expect(toMarkdown(REPORT, { date: "2026-11-25" })).toBe(EXPECTED);
    });

    it("adds names, details, files, lines and fenced excerpts when asked", () => {
      const md = toMarkdown(REPORT, { date: "2026-11-25", details: true });
      expect(md).toContain("  - Details: raw HTML kept as text\n");
      expect(md).toContain("  - Files: notes/b\\.md\n");
      expect(md).toContain("  - notes/b\\.md, line 3, 9\n");
      expect(md).toContain("    ```\n    <div>`x`</div>\n    ```\n");
      expect(md).toContain("### Leads (1 row)");
      expect(md).toContain("| Won | checkbox |");
      expect(md).not.toContain("are left out of this report");
    });

    it("never shows table or column names by default", () => {
      const md = toMarkdown(REPORT, { date: "2026-11-25" });
      expect(md).not.toContain("Leads");
      expect(md).not.toContain("Won");
      expect(md).not.toContain("notes/b");
    });
  });

  describe("negative", () => {
    it("can't be broken by markup in names from the export", () => {
      const hostile: CheckReport = { ...REPORT, databases: [{ name: "# Hi\n| a |", path: "x.csv", columns: [{ name: "a|b", type: "text", confidence: "certain", candidates: [], note: null }] }] };
      const md = toMarkdown(hostile, { date: "2026-11-25", details: true });
      expect(md).toContain("### \\# Hi \\| a \\| (0 rows)");
      expect(md).toContain("| a\\|b | text | yes |");
    });

    it("keeps an excerpt full of backticks inside its fence", () => {
      const text = "a ``` b ```` c";
      const fenced = fence(text);
      expect(fenced.startsWith("`````\n")).toBe(true);
      expect(fenced.endsWith("\n`````")).toBe(true);
      expect(fenced.split("\n").slice(1, -1).join("\n")).toBe(text);
    });
  });

  describe("edge cases", () => {
    it("says how to get the names in the caller's words, and only when they're left out", () => {
      const hint = "Download the report with names to include them.";
      expect(toMarkdown(REPORT, { date: "2026-11-25", namesHint: hint })).toContain(`excerpts are left out of this report. ${hint}\n`);
      expect(toMarkdown(REPORT, { date: "2026-11-25", namesHint: hint })).not.toContain("--details");
      expect(toMarkdown(REPORT, { date: "2026-11-25", namesHint: hint, details: true })).not.toContain(hint);
    });

    it("says so when everything carries over, or nothing does", () => {
      const clean = toMarkdown({ ...REPORT, changes: [], databases: [] }, { date: "2026-11-25" });
      expect(clean).toContain("Everything carries over exactly.");
      expect(clean).not.toContain("## Tables");
      expect(toMarkdown({ ...REPORT, exact: [] }, { date: "2026-11-25" })).toContain("Nothing carried over exactly.");
    });

    it("rounds the exact share down, and never says 100% while something changed", () => {
      expect([percentExact(0.996, true), percentExact(1, false), percentExact(0.999, false), percentExact(0, true), percentExact(0.505, true)]).toEqual(["99%", "100%", "99%", "0%", "50%"]);
    });

    it("uses singular and plural words and thousands separators", () => {
      const big = toMarkdown({ ...REPORT, summary: { ...REPORT.summary, pages: 1, attachments: 12_345, outcomes: { exact: 1, approximate: 1, skipped: 2, failed: 0 } } }, { date: "2026-11-25" });
      expect(big).toContain("- 1 page, 1 table and 12,345 other files found, in 1 folder.");
      expect(big).toContain("- 1 thing changes a little, 2 are left out, and 0 couldn't be read.");
    });

    it("escapes every Markdown character and flattens line breaks", () => {
      expect(escapeInline("a*b_c`d[e](f)#g|h<i>!\r\nj")).toBe("a\\*b\\_c\\`d\\[e\\]\\(f\\)\\#g\\|h\\<i\\>\\! j");
      expect(escapeInline("a&amp;b\u0007c\u202Ed")).toBe("a\\&amp;bcd");
      expect(fence("")).toBe("```\n\n```");
    });
  });
});
