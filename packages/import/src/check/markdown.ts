import type { LinkCount } from "../types.ts";
import type { CheckReport } from "./report.ts";

/**
 * The import check's report as Markdown, to save or send (docs/design/partner-demo.md, 1b). Names of files, tables and
 * columns, and excerpts, are the team's own content, so they are left out unless `details` is set. Everything taken
 * from the export is escaped.
 */

export type MarkdownOptions = {
  /** Include file, table and column names, sample lines, technical reasons and preserved excerpts. */
  details?: boolean;
  /** The date shown on the report, ISO yyyy-mm-dd; passed in so the output is reproducible. */
  date: string;
  /** How to get the names, said when they're left out; the CLI's flag by default. */
  namesHint?: string;
};

/** Text from an export, safe inside a Markdown line or table cell: no markup, no line breaks, no control characters. */
export function escapeInline(text: string): string {
  return text
    .replace(/[\r\n]+/g, " ")
    .replace(/[\u0000-\u001f\u007f​-‏‪-‮⁦-⁩]/g, "")
    .replace(/([\\`*_{}[\]()#+\-.!|<>~&])/g, "\\$1");
}

/** A fenced block that no run of backticks in the text can close early. */
export function fence(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const marks = "`".repeat(Math.max(3, longest + 1));
  return `${marks}\n${text}\n${marks}`;
}

/** The exact share as a whole percent, rounded down, and never 100% while anything changed. */
export function percentExact(share: number, anyChange: boolean): string {
  const percent = Math.floor(share * 100);
  return `${anyChange ? Math.min(99, percent) : percent}%`;
}

const plural = (count: number, one: string, many: string) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

/** How many links between pages work, or null when there are none to speak of. */
export function linksLine(links: LinkCount | undefined): string | null {
  if (links === undefined) return null;
  const { working, broken } = links;
  const all = working + broken;
  if (all === 0) return null;
  const n = (x: number) => x.toLocaleString("en-US");
  if (all === 1) return broken === 0 ? "The one link between pages works." : "The one link between pages doesn't work: what it points to isn't here, or isn't clear.";
  if (broken === 0) return `All ${n(all)} links between pages work.`;
  return `${n(working)} of ${n(all)} links between pages ${working === 1 ? "works" : "work"}. ${n(broken)} ${broken === 1 ? "doesn't" : "don't"}: what ${broken === 1 ? "it points" : "they point"} to isn't here, or isn't clear.`;
}

const SECTIONS = [
  ["failed", "Couldn't be read"],
  ["skipped", "Left out"],
  ["approximate", "Changed"],
] as const;

export function toMarkdown(report: CheckReport, options: MarkdownOptions): string {
  const { summary } = report;
  const details = options.details === true;
  const changed = summary.outcomes.approximate + summary.outcomes.skipped + summary.outcomes.failed;
  const lines: string[] = [];
  lines.push("# Import check", "");
  lines.push(`Checked ${options.date}, reader version ${escapeInline(summary.readerVersion)}. Nothing was imported or stored.`, "");
  lines.push("## Summary", "");
  lines.push(`- ${plural(summary.pages, "page", "pages")}, ${plural(summary.databases.length, "table", "tables")} and ${plural(summary.attachments, "other file", "other files")} found, in ${plural(summary.folders, "folder", "folders")}.`);
  const links = linksLine(summary.links);
  if (links !== null) lines.push(`- ${links}`);
  lines.push(`- ${percentExact(summary.exactShare, changed > 0)} of what we found carries over exactly.`);
  lines.push(`- ${plural(summary.outcomes.approximate, "thing changes", "things change")} a little, ${plural(summary.outcomes.skipped, "is", "are")} left out, and ${summary.outcomes.failed.toLocaleString("en-US")} couldn't be read.`);
  lines.push("");

  lines.push("## What changes", "");
  if (report.changes.length === 0) lines.push("Everything carries over exactly.", "");
  for (const [outcome, title] of SECTIONS) {
    const changes = report.changes.filter((change) => change.outcome === outcome);
    if (changes.length === 0) continue;
    lines.push(`### ${title}`, "");
    for (const change of changes) {
      lines.push(`- **${escapeInline(change.label)}** (${change.count.toLocaleString("en-US")}): ${change.plain ?? "No reason was recorded."}`);
      if (!details) continue;
      for (const detail of change.details) lines.push(`  - Details: ${escapeInline(detail)}`);
      lines.push(`  - Files: ${change.files.map(escapeInline).join(", ")}`);
      for (const sample of change.samples) lines.push(`  - ${escapeInline(sample.file)}, line ${sample.lines.join(", ")}`);
      for (const excerpt of change.excerpts) lines.push("", fence(excerpt).replace(/^/gm, "    "), "");
    }
    lines.push("");
  }

  if (report.databases.length > 0) {
    lines.push("## Tables", "");
    report.databases.forEach((db, index) => {
      const rows = summary.databases.find((s) => s.path === db.path)?.rows ?? 0;
      lines.push(`### ${details ? escapeInline(db.name) : `Table ${index + 1}`} (${plural(rows, "row", "rows")})`, "");
      lines.push("| Column | Read as | Sure? |", "| --- | --- | --- |");
      db.columns.forEach((column, i) => {
        const sure = column.confidence === "certain" ? "yes" : `check: could also be ${column.candidates.filter((c) => c !== column.type).map(escapeInline).join(", ") || "text"}`;
        lines.push(`| ${details ? escapeInline(column.name) : `Column ${i + 1}`} | ${escapeInline(column.type)} | ${sure} |`);
      });
      lines.push("");
    });
  }

  lines.push("## Carries over exactly", "");
  if (report.exact.length === 0) lines.push("Nothing carried over exactly.", "");
  else lines.push(...report.exact.map((item) => `- ${escapeInline(item.label)}: ${item.count.toLocaleString("en-US")}`), "");
  if (!details) lines.push(`File, table and column names and excerpts are left out of this report. ${options.namesHint ?? "Run with `--details` to include them."}`, "");
  return `${lines.join("\n").trimEnd()}\n`;
}
