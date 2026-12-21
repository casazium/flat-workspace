import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { importFiles } from "./node.ts";
import { outlinePages } from "./fidelity/outline.ts";
import { PUBLISHED } from "./check/published.ts";
import { BASELINE_PATH, constructScores, folderOutlines, csvFileCorrect, formatOfFile, formatScore, labelCounts, loadFixtures, PUBLISHED_PATH, publishedModule, publishedScores, weightOf } from "./fidelity/score.ts";
import type { ImportBundle, ReportItem } from "./types.ts";

const fixtures = loadFixtures();
const results = new Map<string, ImportBundle>();
const bundle = async (id: string) => {
  if (!results.has(id)) results.set(id, await importFiles(fixtures.find((f) => f.id === id)!.input, { workers: 1 }));
  return results.get(id)!;
};
const item = (construct: string, outcome: ReportItem["outcome"], count = 1): ReportItem => ({ file: "f.md", construct, outcome, count, sampleLines: [] });

describe("golden files", () => {
  describe("positive", () => {
    it.each(fixtures.filter((f) => f.format !== "csv").map((f) => f.id))("%s matches its hand-written output and labels", async (id) => {
      const fixture = fixtures.find((f) => f.id === id)!;
      const b = await bundle(id);
      expect(outlinePages(b)).toEqual(fixture.expected.pages);
      expect(folderOutlines(b)).toEqual(fixture.expected.folders ?? {});
      expect(labelCounts(b, "approximate")).toEqual(fixture.expected.approximate ?? {});
      expect(labelCounts(b, "skipped")).toEqual(fixture.expected.skipped ?? {});
      expect(labelCounts(b, "failed")).toEqual(fixture.expected.failed ?? {});
    });

    it.each(fixtures.filter((f) => f.format === "csv").map((f) => f.id))("%s infers the right column types and labels", async (id) => {
      const fixture = fixtures.find((f) => f.id === id)!;
      const b = await bundle(id);
      const got = b.databases[0]!.columns.map((c) => ({ name: c.property.name, type: c.property.type, confidence: c.confidence }));
      expect(got).toEqual(fixture.expected.databases!["data.csv"]!.columns.map(({ name, type, confidence }) => ({ name, type, confidence })));
      expect(csvFileCorrect(b, fixture.expected)).toBe(true);
      expect(labelCounts(b, "approximate")).toEqual(fixture.expected.approximate ?? {});
    });

    it("meets the proposal's CSV target: at least 95% of at least 40 files", async () => {
      const csv = fixtures.filter((f) => f.format === "csv");
      let right = 0;
      for (const f of csv) if (csvFileCorrect(await bundle(f.id), f.expected)) right++;
      expect(csv.length).toBeGreaterThanOrEqual(40);
      expect(right / csv.length).toBeGreaterThanOrEqual(0.95);
    }, 60_000);
  });

  describe("negative", () => {
    it("the scores the import check publishes are this build's, written as the fidelity tool writes them", async () => {
      const runs = await Promise.all(fixtures.map(async (fixture) => ({ fixture, bundle: await bundle(fixture.id) })));
      const current = publishedScores(runs);
      expect(PUBLISHED, "run `pnpm --filter @workspace/import fidelity --write-baseline`").toEqual(current);
      expect(readFileSync(PUBLISHED_PATH, "utf8")).toBe(publishedModule(current));
      expect(current.formats.csv.fixtures + current.formats.markdown.fixtures + current.formats.html.fixtures).toBe(fixtures.length);
    }, 60_000);

    it("no construct falls below its committed baseline, and none disappears", async () => {
      const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Record<string, Record<string, number>>;
      expect(Object.keys(baseline).sort()).toEqual(fixtures.map((f) => f.id).sort());
      for (const f of fixtures) {
        const scores = constructScores((await bundle(f.id)).report.items);
        for (const [construct, floor] of Object.entries(baseline[f.id]!)) {
          expect(scores[construct], `${f.id}: ${construct}`).toBeGreaterThanOrEqual(floor);
        }
      }
    }, 60_000);

    it("csvFileCorrect fails on a wrong type, name, confidence, format, count or missing file", async () => {
      const f = fixtures.find((x) => x.id === "csv/percent")!;
      const b = await bundle(f.id);
      const base = f.expected.databases!["data.csv"]!.columns[0]!;
      const check = (columns: typeof base[]) => csvFileCorrect(b, { databases: { "data.csv": { columns } } });
      expect(check([base])).toBe(true);
      expect(check([{ ...base, type: "text" }])).toBe(false);
      expect(check([{ ...base, name: "other" }])).toBe(false);
      expect(check([{ ...base, confidence: "needs-confirmation" }])).toBe(false);
      expect(check([{ ...base, format: "plain" }])).toBe(false);
      expect(check([base, base])).toBe(false);
      expect(csvFileCorrect(b, { databases: { "missing.csv": { columns: [base] } } })).toBe(false);
    });

    it("scores a skipped or failed construct as zero", () => {
      expect(constructScores([item("x", "skipped"), item("y", "failed")])).toEqual({ x: 0, y: 0 });
    });
  });

  describe("edge cases", () => {
    it("averages over occurrences: exact 1, approximate 0.5", () => {
      expect(constructScores([item("p", "exact", 3), item("p", "approximate", 1)])).toEqual({ p: 0.875 });
    });

    it("weights columns and views five times a block, and relations, rollups and formulas ten times", () => {
      expect(weightOf("column:number")).toBe(5);
      expect(weightOf("paragraph")).toBe(1);
      expect([weightOf("view:board"), weightOf("relation"), weightOf("rollup"), weightOf("formula"), weightOf("relations"), weightOf("view")]).toEqual([5, 10, 10, 10, 1, 1]);
      expect(formatScore({ paragraph: 1, "column:text": 0 })).toBeCloseTo(1 / 6, 3);
    });

    it("scores nothing as zero rather than dividing by zero", () => {
      expect(formatScore({})).toBe(0);
    });

    it("classifies files by extension", () => {
      expect(["a.md", "a.MARKDOWN", "a.htm", "a.HTML", "a.tsv", "a.csv", "a.png", "noext"].map(formatOfFile)).toEqual(["markdown", "markdown", "html", "html", "csv", "csv", "other", "other"]);
    });
  });
});
