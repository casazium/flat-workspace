import { readCell, type ReadingKey } from "@workspace/import/screen";
import type { BackCounts, Draft, ExportSummary, Fix, JobView, Look, PreviewColumn, PreviewDatabase, Reimport, Result, StartBody, StartChoices, TakenBack, Why, Worth } from "./client.ts";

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

/** Whether to point the member at a column: the readers weren't sure, or another reading fits it and makes something else of it. */
export const needsLook = (column: PreviewColumn): boolean => column.confidence !== "certain" || ((column.readings ?? []).length > 0 && column.alike !== true);

/**
 * Whether a table has something to decide: a folder that could be a database or pages, or a column to look at. The
 * column its row titles come from is read as text either way. One filled in with earlier choices is always shown, so
 * nothing is chosen for a member unseen (decision 0199).
 */
export function toDecide(d: PreviewDatabase): boolean {
  if (d.refused !== null) return false;
  if (d.kept === true) return true;
  if (d.folder === true && d.fixed !== true) return true;
  if (d.choice.as === "pages") return false;
  return d.columns.some((c) => c.written === undefined && needsLook(c) && (d.folder === true || c.index !== d.choice.title));
}

/** The choices as the screen starts them: those saved before, else the server's defaults, each column as found, a folder as the server offers it. */
export function initialChoices(databases: readonly PreviewDatabase[], draft: Draft | null = null): StartChoices {
  return Object.fromEntries(
    databases
      .filter((d) => d.refused === null)
      .map((d) => ({ ...d, choice: draft?.databases[d.id] ?? d.choice }))
      .map((d) => [
        d.id,
        {
          title: d.choice.title,
          columns: Object.fromEntries(d.columns.map((c) => [c.index, d.choice.columns[c.index] === undefined || d.choice.columns[c.index] === "inferred" ? c.type : d.choice.columns[c.index]!])),
          ...(d.choice.as === undefined ? {} : { as: d.choice.as }),
        },
      ]),
  );
}

/**
 * What the start request sends for the choices: a database imported before keeps its row titles and the columns it
 * had (decision 0063), and a folder's rows are titled by their pages, so those aren't sent.
 */
export function startBody(databases: readonly PreviewDatabase[], choices: StartChoices): StartBody {
  const out: StartBody = {};
  for (const d of databases) {
    const choice = choices[d.id];
    if (choice === undefined) continue;
    const written = new Set(d.columns.filter((c) => c.written !== undefined).map((c) => c.index));
    out[d.id] = {
      ...(d.fixed === true || d.folder === true ? {} : { title: choice.title }),
      columns: Object.fromEntries(Object.entries(choice.columns).filter(([index]) => !written.has(Number(index)))),
      ...(choice.as === undefined ? {} : { as: choice.as }),
    };
  }
  return out;
}

/** A re-import's preview in a sentence: "Imported before: 2 pages and 3 rows changed, 1 new page; 5 unchanged." */
export function reimportLine(r: Reimport): string {
  const changed = r.changed.pages + r.changed.rows === 0 ? "nothing changed" : `${[r.changed.pages > 0 ? count(r.changed.pages, "page", "pages") : null, r.changed.rows > 0 ? count(r.changed.rows, "row", "rows") : null].filter((x) => x !== null).join(" and ")} changed`;
  const added = [
    r.added.pages > 0 ? count(r.added.pages, "new page", "new pages") : null,
    r.added.databases > 0 ? count(r.added.databases, "new database", "new databases") : null,
    r.added.rows > 0 ? count(r.added.rows, "new row", "new rows") : null,
  ].filter((x) => x !== null);
  return `This export was imported before: ${[changed, ...added].join(", ")}; ${r.unchanged.toLocaleString("en-US")} unchanged.`;
}

/**
 * What an export from this product holds, before it's imported (decision 0119): where it came from, what it brings,
 * and what happens to its Private pages and comments.
 */
export function exportLines(e: ExportSummary): string[] {
  const day = new Date(e.exportedAt).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const { pages, databases, rows, comments, files } = e.counts;
  const parts = [
    count(pages, "page", "pages"),
    databases > 0 ? `${count(databases, "database", "databases")} with ${count(rows, "row", "rows")}` : null,
    comments > 0 ? count(comments, "comment", "comments") : null,
    files > 0 ? count(files, "file", "files") : null,
  ].filter((x) => x !== null);
  const lines = [`Export from this product: “${e.workspace}”, exported ${day}.`, `It brings ${parts.join(", ")}.`];
  if (e.counts.private > 0) lines.push(`${count(e.counts.private, "page was", "pages were")} in the Private section of whoever exported it, so ${e.counts.private === 1 ? "it goes" : "they go"} into yours.`);
  if (comments > 0) lines.push("Comments are added by you, each starting with who wrote it and when. Nobody is notified.");
  if (e.notes > 0) lines.push(`${count(e.notes, "thing in it was", "things in it were")} changed or left out when it was read; the result lists ${e.notes === 1 ? "it" : "them"}.`);
  return lines;
}

/** What a screen reader is told as an import moves on by itself. Its counts aren't: each second would be a new sentence. */
export function saidLine(job: JobView): string {
  if (!job.mine || job.takenBack != null) return "";
  return { uploading: "", reading: "The files are being read.", ready: "The files are read.", writing: "The import has started.", done: "The import is done.", failed: "", cancelled: "" }[job.state];
}

/** Said of a step that's over, when Back leads to it. `where` is where the import goes, in words; `sending`: its files are on their way now. */
export function pastLine(job: JobView, where: string, sending: boolean): string {
  const name = `“${job.sourceKey}”`;
  switch (job.state) {
    case "uploading":
      return `${name} will be put ${where}, and ${sending ? "its files are being uploaded" : "not all its files have arrived"}. To change where it goes, cancel it and start again.`;
    case "reading":
    case "ready":
      return `${name} will be put ${where}, and its files are uploaded. To change either, cancel it and start again.`;
    case "writing":
      return `${name} is being put ${where}. What it was started with can't be changed now.`;
    default:
      return `${name} was put ${where}. That import is over; you can start another from its last step.`;
  }
}

/** What a re-import changed, for the result; null for a first import. */
export function updatedLine(result: Result): string | null {
  if (result.updated === undefined) return null;
  const { pages, rows } = result.updated;
  const parts = [pages > 0 ? count(pages, "page", "pages") : null, rows > 0 ? count(rows, "row", "rows") : null].filter((x) => x !== null);
  // A first import: there was nothing to update.
  if (parts.length === 0 && (result.unchanged ?? 0) === 0) return null;
  return `${parts.length === 0 ? "Updated nothing" : `Updated ${parts.join(" and ")}`}; ${(result.unchanged ?? 0).toLocaleString("en-US")} unchanged.`;
}

export function progressLine(job: JobView): string {
  if (job.takenBack != null) return "This import was taken back.";
  switch (job.state) {
    case "uploading":
      return `Uploaded ${bytes(job.files.received)} of ${bytes(job.files.bytes)}`;
    case "reading":
      return "Reading your files…";
    case "ready":
      return "Read, and waiting to be started.";
    case "writing":
      return movingLine(job);
    case "done":
      return "Imported.";
    case "failed":
      return "The import stopped.";
    case "cancelled":
      return "The import was cancelled.";
  }
}

/** How far an import is: "Moved 120 of 1,010 pages and 0 of 5,000 rows". */
function movingLine({ progress, result }: JobView): string {
  const { batches, done } = progress;
  const moved = result?.moved;
  if (moved !== undefined && moved.ofPages + moved.ofRows > 0) {
    const of = (n: number, all: number, one: string, many: string) => (all === 0 ? null : `${n.toLocaleString("en-US")} of ${count(all, one, many)}`);
    return `Moved ${[of(moved.pages, moved.ofPages, "page", "pages"), of(moved.rows, moved.ofRows, "row", "rows")].filter((x) => x !== null).join(" and ")}`;
  }
  // Nothing written yet, only records to bring up to date, or a server from before.
  if (batches === null || batches === 0 || done === 0) return "Getting started…";
  return `Moved part ${Math.min(done, batches).toLocaleString("en-US")} of ${batches.toLocaleString("en-US")}`;
}

/** Why a page is worth opening: "12 links to other pages, 2 tables". Empty when it's only one of a few. */
export function worthLine(w: Worth): string {
  return [
    w.changed > 0 ? count(w.changed, "thing changed on the way", "things changed on the way") : null,
    w.links > 0 ? count(w.links, "link to another page", "links to other pages") : null,
    w.tables > 0 ? count(w.tables, "table", "tables") : null,
    w.rows > 0 ? count(w.rows, "row", "rows") : null,
  ]
    .filter((x) => x !== null)
    .join(", ");
}

/** What isn't named beside a thing to put right: "and 3 more", or "3 files" where none is named. */
export const moreLine = (fix: Fix): string | null => (fix.more <= 0 ? null : fix.pages.length + fix.files.length > 0 ? `and ${fix.more.toLocaleString("en-US")} more` : count(fix.more, "file", "files"));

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

/** "38 pages and 1 database with 20 rows"; null for nothing. */
function backCount({ pages, databases, rows }: BackCounts): string | null {
  const table = databases === 0 ? null : `${count(databases, "database", "databases")} with ${count(rows, "row", "rows")}`;
  const parts = [pages === 0 ? null : count(pages, "page", "pages"), table].filter((x) => x !== null);
  return parts.length === 0 ? null : parts.join(" and ");
}

/** What taking an import back will do, said before asking (decision 0154). */
export function lookLines(look: Look): string[] {
  const goes = backCount(look.goes);
  const one = look.goes.pages + look.goes.databases === 1;
  const lines: string[] = [];
  if (goes !== null) lines.push(`${goes} ${one ? "goes" : "go"} to the trash.`);
  else if (look.trashed > 0) lines.push(`${look.stayed > 0 ? "Everything else it made" : "Everything it made"} is in the trash already. Take it back, and importing this export again adds those pages again.`);
  else lines.push("There's nothing to take back: everything it made was changed or deleted since.");
  if (look.stayed > 0) {
    const stay = `${look.stayed.toLocaleString("en-US")} ${look.stayed === 1 ? "stays" : "stay"}`;
    // Those the asker may not see aren't named.
    lines.push(look.stays.length === 0 ? `${stay}, in someone else's Private pages.` : `${stay}, because of changes made after the import.`);
  }
  return lines;
}
/** Whether there's anything for taking it back to do. */
export const canGo = (look: Look): boolean => look.goes.pages + look.goes.databases + look.goes.rows + look.trashed > 0;

/** What went, once an import was taken back. */
export function takenLine(back: TakenBack): string {
  const went = backCount(back);
  const stayed = back.stayed === 0 ? "" : ` ${back.stayed.toLocaleString("en-US")} stayed, because of changes made after the import.`;
  return `${went === null ? `${back.stayed > 0 ? "Everything else it made" : "Everything it made"} was in the trash already.` : `${went} went to the trash.`}${stayed}`;
}

const WHY: Record<Why, string> = {
  words: "its text was changed",
  place: "it was renamed, moved or given an icon",
  table: "this table was changed, or another table links to it",
  shared: "it's shared with a guest, or has a public link",
  comments: "it has comments",
  added: "a page was added inside it",
  holds: "something inside it stays",
  inside: "the page or table it's in stays",
};
export const whyLabel = (why: Why): string => WHY[why] ?? "it was changed";

/** Where the import goes, in words, for the screen's summary. */
export function destinationLine(job: Pick<JobView, "destination" | "parentId">, titleOf: (id: string) => string | undefined): string {
  if (job.destination === "top") return "at the top level of the workspace";
  if (job.destination === "private") return "in your Private pages";
  const title = job.parentId === null ? undefined : titleOf(job.parentId);
  return title === undefined || title === "" ? "under a page" : `under “${title}”`;
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
