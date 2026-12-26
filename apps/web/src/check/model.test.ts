import { describe, expect, it } from "vitest";
import { comparison, contactLink, groupsOf, headline, ignoredLine, isoDate, percent, progressLine, reportNames } from "./model.ts";
import { sampleReport } from "./testing.ts";

const PUBLISHED = { formats: { markdown: { score: 0.85, fixtures: 8 }, html: { score: 0.72, fixtures: 5 }, csv: { score: 0.83, fixtures: 45 } }, csvColumns: { right: 45, total: 45 } };

describe("positive", () => {
  it("heads the report with what was found and the share that carries over exactly", () => {
    expect(headline(sampleReport())).toEqual({ found: "2 pages, 1 table and 1 other file", exact: "60% carries over exactly", links: null });
  });

  it("groups not carried over (unreadable and left out), changed, and exact, with totals", () => {
    const groups = groupsOf(sampleReport());
    expect(groups.map((g) => [g.key, g.title, g.total, g.items.map((i) => i.label)])).toEqual([
      ["lost", "Not carried over", 2, ["unreadable files", "embedded frames"]],
      ["approximate", "Changes a little", 2, ["images"]],
      ["exact", "Carries over exactly", 6, ["paragraphs", "headings"]],
    ]);
    expect(groups[1]!.items[0]).toEqual({ label: "images", count: 2, plain: "images reason", files: ["a.md", "b.md"] });
    expect(groups[2]!.items[0]).toEqual({ label: "paragraphs", count: 5, plain: null, files: [] });
  });

  it("compares each format the export has with our published score, in a fixed order", () => {
    expect(comparison({ markdown: 0.9, html: null, csv: 0.5 }, PUBLISHED)).toEqual([
      { format: "markdown", name: "Markdown", theirs: 0.9, ours: 0.85, fixtures: 8 },
      { format: "csv", name: "CSV", theirs: 0.5, ours: 0.83, fixtures: 45 },
    ]);
  });

  it("names the downloads by date, and builds a mailto with subject and body filled in", () => {
    expect(reportNames("2026-12-10")).toEqual({ withNames: "import-check-2026-12-10.md", withoutNames: "import-check-2026-12-10-without-names.md" });
    const link = contactLink("team@example.com", "2026-12-10")!;
    const url = new URL(link);
    expect(url.protocol).toBe("mailto:");
    expect(url.pathname).toBe("team@example.com");
    expect(url.searchParams.get("subject")).toBe("Import check report, 2026-12-10");
    expect(url.searchParams.get("body")).toContain("The report is attached.");
  });

  it("says which phase and file number a check is on", () => {
    expect(progressLine({ phase: "reading", file: "a.md", done: 0, total: 3 })).toBe("Reading file 1 of 3");
    expect(progressLine({ phase: "checking", file: "b.md", done: 1, total: 2 })).toBe("Checking file 2 of 2");
  });

  it("counts files left out before checking, by why, in the order met", () => {
    expect(ignoredLine([{ path: ".DS_Store", why: "system file" }, { path: "l", why: "link" }, { path: "x/Thumbs.db", why: "system file" }])).toBe("2 system files, 1 link");
    expect(ignoredLine([{ path: "big.bin", why: "too large" }, { path: "d", why: "not a file" }, { path: "e", why: "not a file" }])).toBe("1 file too large to read, 2 entries that aren't files");
    expect(ignoredLine([{ path: ".a", why: "hidden folder" }])).toBe("1 hidden folder");
    expect(ignoredLine([{ path: ".a", why: "hidden folder" }, { path: "b/.c", why: "hidden folder" }])).toBe("2 hidden folders");
  });
});

describe("negative", () => {
  it("shows no contact link without a plausible address", () => {
    for (const email of [undefined, "", "  ", "team", "team@", "@example.com", "a b@example.com", "team@example", "team@example.com?cc=x@evil.test", "a@b.c&body=x", 'a"@b.com'])
      expect(contactLink(email, "2026-12-10"), String(email)).toBeNull();
  });

  it("never says 100% while anything changed, and gives no comparison for an export with no known format", () => {
    const almost = sampleReport({ summary: { ...sampleReport().summary, exactShare: 0.999, outcomes: { exact: 999, approximate: 1, skipped: 0, failed: 0 } } });
    expect(headline(almost).exact).toBe("99% carries over exactly");
    expect(comparison({ markdown: null, html: null, csv: null }, PUBLISHED)).toEqual([]);
    expect(ignoredLine([])).toBeNull();
  });
});

describe("edge cases", () => {
  it("writes counts in the singular for one and with separators for thousands", () => {
    const report = sampleReport({ summary: { ...sampleReport().summary, pages: 1, databases: [], attachments: 12_345 } });
    expect(headline(report).found).toBe("1 page, 0 tables and 12,345 other files");
    expect(progressLine({ phase: "reading", file: "a", done: 1_233, total: 5_000 })).toBe("Reading file 1,234 of 5,000");
    expect(progressLine(null)).toBe("Opening what you dropped…");
  });

  it("says 100% when nothing changed, and groups an export with no changes and nothing exact as empty", () => {
    const clean = sampleReport({ changes: [], exact: [], summary: { ...sampleReport().summary, exactShare: 1, outcomes: { exact: 0, approximate: 0, skipped: 0, failed: 0 } } });
    expect(headline(clean).exact).toBe("100% carries over exactly");
    expect(groupsOf(clean).map((g) => [g.total, g.items.length])).toEqual([[0, 0], [0, 0], [0, 0]]);
  });

  it("puts links first only when the report counted some, and shows a few that don't work", () => {
    const base = sampleReport();
    const line = (links?: { working: number; broken: number }) => headline(sampleReport({ summary: { ...base.summary, ...(links ? { links } : {}) } })).links;
    // A report kept before links were counted has no line.
    expect([line(), line({ working: 0, broken: 0 }), line({ working: 0, broken: 1 })]).toEqual([null, null, "The one link between pages doesn't work. It's under “links” below."]);
    expect(line({ working: 412, broken: 18 })).toMatch(/^412 of 430 links between pages work\. 18 don't/);
    const excerpts = ["[[A]]", "[[A]]", ...Array.from({ length: 12 }, (_, i) => `[[${i}]]`)];
    const change = base.changes[2]!;
    const items = groupsOf(sampleReport({ changes: [{ ...change, label: "links", excerpts }, { ...change, label: "links" }, { ...change, excerpts }] }))[1]!.items;
    expect(items.map((i) => i.examples?.length)).toEqual([10, undefined, undefined]);
    expect(items[0]!.examples!.slice(0, 2)).toEqual(["[[A]]", "[[0]]"]);
  });

  it("rounds scores down to a whole percent, without floating-point slips", () => {
    expect([percent(0), percent(0.29), percent(0.8534), percent(0.9999), percent(1), percent(0.57)]).toEqual(["0%", "29%", "85%", "99%", "100%", "57%"]);
  });

  it("dates by the local calendar, padded, and trims the contact address", () => {
    expect(isoDate(new Date(2026, 0, 5, 23, 59))).toBe("2026-01-05");
    expect(isoDate(new Date(2026, 11, 31, 0, 0))).toBe("2026-12-31");
    expect(contactLink("  team@example.com ", "d")).toMatch(/^mailto:team@example\.com\?/);
  });
});
