import type { Change, CheckReport } from "@workspace/import/browser";

/** A small report for the page's tests: 2 pages, a table, a file, and one of each kind of change. */
export function sampleReport(over: Partial<CheckReport> = {}): CheckReport {
  const change = (outcome: Change["outcome"], label: string, count: number, files: string[]): Change => ({
    outcome,
    constructs: [label],
    label,
    plain: `${label} reason`,
    details: [],
    count,
    files,
    samples: [],
    excerpts: [],
  });
  return {
    summary: {
      readerVersion: "test",
      pages: 2,
      folders: 1,
      databases: [{ name: "Tasks", path: "Tasks.csv", rows: 3, columns: 2 }],
      attachments: 1,
      outcomes: { exact: 6, approximate: 2, skipped: 1, failed: 1 },
      exactShare: 0.6,
      ...over.summary,
    },
    changes: over.changes ?? [change("failed", "unreadable files", 1, ["bad.html"]), change("skipped", "embedded frames", 1, ["a.md"]), change("approximate", "images", 2, ["a.md", "b.md"])],
    databases: over.databases ?? [
      {
        name: "Tasks",
        path: "Tasks.csv",
        columns: [
          { name: "Name", type: "text", confidence: "certain", candidates: ["text"], note: null },
          { name: "Due", type: "date", confidence: "needs-confirmation", candidates: ["date", "text"], note: null },
        ],
      },
    ],
    exact: over.exact ?? [
      { constructs: ["paragraph"], label: "paragraphs", count: 5 },
      { constructs: ["heading"], label: "headings", count: 1 },
    ],
  };
}
