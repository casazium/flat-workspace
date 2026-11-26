import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { importFiles } from "../importer.ts";
import { because } from "../reasons.ts";
import type { ImportBundle, ReportItem } from "../types.ts";
import { readFolder } from "./folder.ts";
import { toMarkdown } from "./markdown.ts";
import { checkReport, constructLabel } from "./report.ts";

const DEMO = fileURLToPath(new URL("../../../../fixtures/open-formats/demo-workspace", import.meta.url));

const item = (file: string, construct: string, outcome: ReportItem["outcome"], count: number, extra: Partial<ReportItem> = {}): ReportItem => ({ file, construct, outcome, count, sampleLines: [], ...extra });

/** A small bundle written by hand, so the expected report is counted by hand too. */
const BUNDLE: ImportBundle = {
  readerVersion: "3",
  pages: [{ id: "p1", path: "a.md", parentId: null, title: "A", properties: {}, doc: { type: "doc" }, sourceHash: "s", outputHash: "h" },
    { id: "d1", path: "notes", parentId: null, title: "notes", properties: {}, doc: { type: "doc" }, sourceHash: null, outputHash: "h2" },
  ],
  databases: [],
  attachments: [{ id: "f1", path: "x.png", bytes: 3, contentHash: "c" }],
  report: {
    items: [
      item("a.md", "paragraph", "exact", 6),
      item("a.md", "heading", "approximate", 1, { reason: "level 5 became level 3", code: "heading-level", sampleLines: [4] }),
      item("b.html", "h5", "approximate", 2, { reason: "heading level became 3", code: "html-heading-level", sampleLines: [9] }),
      item("b.html", "style", "skipped", 1, { reason: "not stored", code: "element-dropped" }),
      item("b.html", "p", "exact", 2),
      item("c.md", "file", "failed", 1, { reason: "parsing timed out; source kept as text", code: "file-kept-as-text", preserved: ["```"] }),
    ],
  },
};

describe("the import check report", () => {
  describe("positive", () => {
    it("summarizes a hand-built bundle with hand-counted numbers", () => {
      const { summary } = checkReport(BUNDLE);
      expect(summary).toEqual({ readerVersion: "3", pages: 1, folders: 1, databases: [], attachments: 1, outcomes: { exact: 8, approximate: 3, skipped: 1, failed: 1 }, exactShare: 8 / 13 });
    });

    it("lists changes worst first, merging what reads the same", () => {
      const { changes, exact } = checkReport(BUNDLE);
      expect(changes.map((c) => [c.outcome, c.label, c.count, c.constructs])).toEqual([
        ["failed", "files", 1, ["file"]],
        ["skipped", "styles", 1, ["style"]],
        // A deep Markdown heading and an <h5> have different codes but read the same, so they are one change.
        ["approximate", "headings", 3, ["heading", "h5"]],
      ]);
      expect(changes[2]).toMatchObject({ plain: "Headings deeper than three levels became level-3 headings.", details: ["level 5 became level 3", "heading level became 3"], files: ["a.md", "b.html"], samples: [{ file: "a.md", lines: [4] }, { file: "b.html", lines: [9] }] });
      expect(changes[0]).toMatchObject({ files: ["c.md"], details: ["parsing timed out; source kept as text"], excerpts: ["```"] });
      expect(exact).toEqual([{ constructs: ["p", "paragraph"], label: "paragraphs", count: 8 }]);
    });

    it("reports the demo workspace as counted from its files", async () => {
      const { input } = readFolder(DEMO);
      const report = checkReport(await importFiles(input, { workers: 1 }));
      // Home, README, the kickoff notes and the onboarding page; and a page for each of the three folders.
      expect(report.summary.pages).toBe(4);
      expect(report.summary.folders).toBe(3);
      expect(report.summary.databases).toEqual([{ name: "Projects", path: "Projects/Projects.csv", rows: 4, columns: 7 }]);
      const find = (label: string, outcome: string) => report.changes.filter((c) => c.label === label && c.outcome === outcome).reduce((n, c) => n + c.count, 0);
      // "#### Deep detail" in the notes and "<h5>Small print</h5>" in the handbook.
      expect(find("headings", "approximate")).toBe(2);
      // The missing logo; the three formula cells in Margin; one comment and one <style>.
      expect(find("images", "approximate")).toBe(1);
      expect(find("spreadsheet formulas", "approximate")).toBe(1);
      expect(find("HTML comments", "skipped")).toBe(1);
      expect(find("styles", "skipped")).toBe(1);
      expect(report.databases[0]!.columns.map((c) => [c.name, c.type])).toEqual([
        ["Name", "text"],
        ["Client", "text"],
        ["Start", "date"],
        ["Budget", "number"],
        ["Billable", "checkbox"],
        ["Stage", "text"],
        ["Margin", "text"],
      ]);
    });
  });

  describe("negative", () => {
    it("never shows a construct's raw name", () => {
      for (const construct of ["column:date", "footnoteReference", "folder", "li", "x-widget", "weird construct!", ""]) {
        const label = constructLabel(construct);
        expect(label, construct).not.toBe(construct);
        expect(label.length, construct).toBeGreaterThan(0);
      }
      expect(constructLabel("column:date")).toBe("date columns");
      expect(constructLabel("x-widget")).toBe("other content");
      expect(constructLabel("marquee")).toBe("<marquee> elements");
    });

    it("says when an item gave no reason, instead of inventing one", () => {
      const report = checkReport({ ...BUNDLE, report: { items: [item("a.md", "html", "approximate", 1)] } });
      expect(report.changes[0]).toMatchObject({ plain: null, details: [] });
      expect(toMarkdown(report, { date: "2026-11-25" })).toContain("No reason was recorded.");
    });

    it("gives every reason the readers produced on the demo workspace a code", async () => {
      const bundle = await importFiles(readFolder(DEMO).input, { workers: 1 });
      expect(bundle.report.items.filter((i) => i.reason !== undefined && i.code === undefined)).toEqual([]);
    });
  });

  describe("edge cases", () => {
    it("counts an empty import as everything exact, with nothing to change", () => {
      const report = checkReport({ readerVersion: "3", pages: [], databases: [], attachments: [], report: { items: [] } });
      expect(report.summary.exactShare).toBe(1);
      expect(report.changes).toEqual([]);
      expect(report.exact).toEqual([]);
    });

    it("keeps samples and excerpts from every file in a merged change", () => {
      const report = checkReport({
        ...BUNDLE,
        report: {
          items: [
            item("a.md", "html", "approximate", 2, { reason: because("raw-html").text, code: "raw-html", sampleLines: [1, 2], preserved: ["<b>"] }),
            item("b.md", "html", "approximate", 1, { reason: "raw HTML kept as text", code: "raw-html", sampleLines: [7], preserved: ["<i>"] }),
          ],
        },
      });
      expect(report.changes).toHaveLength(1);
      expect(report.changes[0]).toMatchObject({ count: 3, files: ["a.md", "b.md"], samples: [{ file: "a.md", lines: [1, 2] }, { file: "b.md", lines: [7] }], excerpts: ["<b>", "<i>"] });
    });

    it("orders equal counts by label, so the report doesn't depend on reading order", () => {
      const items = [item("a", "table", "approximate", 1, { reason: "r", code: "table-alignment" }), item("a", "code", "approximate", 1, { reason: "s", code: "code-fence-info" })];
      const forward = checkReport({ ...BUNDLE, report: { items } }).changes.map((c) => c.label);
      const backward = checkReport({ ...BUNDLE, report: { items: [...items].reverse() } }).changes.map((c) => c.label);
      expect(forward).toEqual(["code blocks", "tables"]);
      expect(backward).toEqual(forward);
    });
  });
});
