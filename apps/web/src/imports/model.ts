import { readCell, type ReadingKey } from "@workspace/import/screen";
import type { JobView, PreviewColumn, PreviewDatabase, StartChoices } from "./client.ts";

/**
 * What the import screen shows (M4 PR 3; decision 0062), worked out apart from React so each rule is tested on its
 * own. Names from the export are shown as text, never as markup.
 */

const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** The size of an upload in words a person reads at a glance. */
export function bytes(n: number): string {
  if (n < 1024) return count(n, "byte", "bytes");
  const units = ["KB", "MB", "GB"];
  let value = n / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** File names that say nothing about the export they're in. */
const GENERIC = /^(?:index|readme|home|default)$/i;

/**
 * What names this export for a later re-import (plan, question 3): a ZIP's name without ".zip", else the folder all
 * the files are in, else the first file by name that isn't an index or readme, else "Import". The member can change it.
 */
export function sourceKeyOf(paths: readonly string[]): string {
  if (paths.length === 0) return "";
  if (paths.length === 1 && /\.zip$/i.test(paths[0]!)) return paths[0]!.split("/").pop()!.replace(/\.zip$/i, "");
  const tops = new Set(paths.map((p) => (p.includes("/") ? p.split("/")[0]! : null)));
  if (tops.size === 1 && !tops.has(null)) return [...tops][0]!;
  const names = paths.map((p) => p.split("/").pop()!.replace(/\.[^.]+$/, "")).filter((n) => n !== "" && !GENERIC.test(n));
  return names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))[0] ?? "Import";
}

export const TYPE_LABELS: Record<string, string> = {
  text: "Text",
  number: "Number",
  checkbox: "Checkbox",
  date: "Date",
  url: "Web address",
  select: "Select",
  multiSelect: "Multi-select",
  person: "Person",
};

export const READING_LABELS: Record<ReadingKey, string> = {
  text: "Text, as written",
  number: "Number (1,234.56)",
  "number-comma": "Number with a decimal comma (1.234,56)",
  "date-ymd": "Date, year first (2024/12/25)",
  "date-dmy": "Date, day first (25/12/2024)",
  "date-mdy": "Date, month first (12/25/2024)",
};

export type ColumnOption = { value: string; label: string };

/** What a column can be: as found, text, and each reading that fits all its cells, without repeats. */
export function columnOptions(column: PreviewColumn): ColumnOption[] {
  const found = { value: column.type, label: `${TYPE_LABELS[column.type] ?? column.type} (as found)` };
  const text = column.type === "text" ? [] : [{ value: "text", label: READING_LABELS.text }];
  const readings = (column.readings ?? []).filter((r) => r !== "text").map((r) => ({ value: r, label: READING_LABELS[r] }));
  return [found, ...text, ...readings];
}

/** A cell as a column chosen this way would show it: as written for the type as found, else as the reading makes it. */
export function sampleAs(column: PreviewColumn, choice: string, cell: string): string {
  if (choice === column.type) return cell;
  const read = readCell(choice as ReadingKey, cell);
  if (!read.ok) return "(doesn't fit)";
  if (read.value === null) return "(empty)";
  return typeof read.value === "number" ? read.value.toLocaleString("en-US", { maximumFractionDigits: 20 }) : read.value;
}

/** Whether to point the member at a column: the readers weren't sure, or another reading fits it. */
export const needsLook = (column: PreviewColumn): boolean => column.confidence !== "certain" || (column.readings ?? []).length > 0;

/** The choices as the screen starts them: the server's defaults, each column as found. */
export function initialChoices(databases: readonly PreviewDatabase[]): StartChoices {
  return Object.fromEntries(
    databases
      .filter((d) => d.refused === null)
      .map((d) => [d.id, { title: d.choice.title, columns: Object.fromEntries(d.columns.map((c) => [c.index, d.choice.columns[c.index] === undefined || d.choice.columns[c.index] === "inferred" ? c.type : d.choice.columns[c.index]!])) }]),
  );
}

export function progressLine(job: JobView): string {
  switch (job.state) {
    case "uploading":
      return `Uploaded ${bytes(job.files.received)} of ${bytes(job.files.bytes)}`;
    case "reading":
      return "Reading your export…";
    case "ready":
      return "Read. Check how it will look, then start the import.";
    case "writing": {
      const { batches, done } = job.progress;
      return batches === null || batches === 0 ? "Writing…" : `Writing part ${Math.min(done + 1, batches).toLocaleString("en-US")} of ${batches.toLocaleString("en-US")}`;
    }
    case "done":
      return "Imported.";
    case "failed":
      return "The import stopped.";
    case "cancelled":
      return "The import was cancelled.";
  }
}

/** The result's counts in a sentence: "3 pages, 1 database with 20 rows and 2 files". */
export function madeLine(counts: { pages: number; databases: number; rows: number; attachments: number }): string {
  const parts = [count(counts.pages, "page", "pages")];
  const databases = count(counts.databases, "database", "databases");
  parts.push(counts.databases === 0 ? databases : `${databases} with ${count(counts.rows, "row", "rows")}`);
  parts.push(count(counts.attachments, "file", "files"));
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

const WHAT: Record<"page" | "database" | "attachment", string> = { page: "Page", database: "Table", attachment: "File" };
export const leftLabel = (what: "page" | "database" | "attachment") => WHAT[what];

/** Where the import goes, in words, for the screen's summary. */
export function destinationLine(job: Pick<JobView, "destination" | "parentId">, titleOf: (id: string) => string | undefined): string {
  if (job.destination === "top") return "at the top level of the workspace";
  if (job.destination === "private") return "in your Private pages";
  const title = job.parentId === null ? undefined : titleOf(job.parentId);
  return title === undefined || title === "" ? "under a page" : `under “${title}”`;
}
