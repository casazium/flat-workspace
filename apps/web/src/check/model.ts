import { linksLine, percentExact, type CheckReport, type FormatScores, type Ignored, type Progress, type Published } from "@workspace/import/screen";

/**
 * What the import check page shows (docs/design/import-check.md, section 5), worked out apart from React so each rule
 * is tested on its own. Names from the team's export are shown on the page as text, never as markup.
 */

const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

export function headline(report: CheckReport): { found: string; exact: string; links: string | null } {
  const { summary } = report;
  const changed = summary.outcomes.approximate + summary.outcomes.skipped + summary.outcomes.failed;
  return {
    found: `${count(summary.pages, "page", "pages")}, ${count(summary.databases.length, "table", "tables")} and ${count(summary.attachments, "other file", "other files")}`,
    exact: `${percentExact(summary.exactShare, changed > 0)} carries over exactly`,
    links: linksLine(summary.links),
  };
}

export type GroupItem = { label: string; count: number; plain: string | null; files: string[]; examples?: string[] };
const MAX_EXAMPLES = 10;
export type Group = { key: "exact" | "approximate" | "lost"; title: string; total: number; items: GroupItem[] };

/** Exact, approximate, and not carried over (left out or unreadable), in the report's order: worst first, then most often. */
export function groupsOf(report: CheckReport): Group[] {
  const changed = (keep: (outcome: string) => boolean) =>
    report.changes.filter((c) => keep(c.outcome)).map((c) => ({ label: c.label, count: c.count, plain: c.plain, files: c.files, ...(c.label === "links" && c.excerpts.length > 0 ? { examples: [...new Set(c.excerpts)].slice(0, MAX_EXAMPLES) } : {}) }));
  const groups: Omit<Group, "total">[] = [
    { key: "lost", title: "Not carried over", items: changed((o) => o === "failed" || o === "skipped") },
    { key: "approximate", title: "Changes a little", items: changed((o) => o === "approximate") },
    { key: "exact", title: "Carries over exactly", items: report.exact.map((e) => ({ label: e.label, count: e.count, plain: null, files: [] })) },
  ];
  return groups.map((g) => ({ ...g, total: g.items.reduce((sum, item) => sum + item.count, 0) }));
}

const FORMAT_NAMES = { markdown: "Markdown", html: "HTML", csv: "CSV" } as const;
export type Comparison = { format: keyof typeof FORMAT_NAMES; name: string; theirs: number; ours: number; fixtures: number };

/** A row for each format the export has, its score beside the one we publish from our own test exports. */
export function comparison(theirs: FormatScores, ours: Published): Comparison[] {
  return (Object.keys(FORMAT_NAMES) as (keyof typeof FORMAT_NAMES)[]).flatMap((format) => {
    const score = theirs[format];
    return score === null ? [] : [{ format, name: FORMAT_NAMES[format], theirs: score, ours: ours.formats[format].score, fixtures: ours.formats[format].fixtures }];
  });
}

/** A score from 0 to 1 as a whole percent, rounded down, so a score just short of 1 never reads as 100%. */
export const percent = (score: number): string => `${Math.floor(Math.round(score * 10_000) / 100)}%`;

/** The local calendar date, yyyy-mm-dd, as the report and its file names show it. */
export function isoDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export const reportNames = (date: string) => ({ withNames: `import-check-${date}.md`, withoutNames: `import-check-${date}-without-names.md` });

/**
 * The "send us the report" link (plan, decision 2): a mailto with the subject filled in, asking for the downloaded
 * report as an attachment, since a page can't attach a file. None without a plausible address, so a build without
 * VITE_CONTACT_EMAIL shows no link.
 */
export function contactLink(email: string | undefined, date: string): string | null {
  const address = email?.trim() ?? "";
  if (!/^[^\s@<>?&#"]+@[^\s@<>?&#"]+\.[^\s@<>?&#".]+$/.test(address)) return null;
  const subject = `Import check report, ${date}`;
  const body = "Hello,\n\nWe ran the import check on our export. The report is attached.\n\n";
  return `mailto:${address}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

export function progressLine(progress: Progress | null): string {
  if (progress === null) return "Opening what you dropped…";
  const verb = progress.phase === "reading" ? "Reading" : "Checking";
  return `${verb} file ${(progress.done + 1).toLocaleString("en-US")} of ${progress.total.toLocaleString("en-US")}`;
}

const WHY: Record<Ignored["why"], [string, string]> = {
  "system file": ["system file", "system files"],
  "hidden folder": ["hidden folder", "hidden folders"],
  link: ["link", "links"],
  "too large": ["file too large to read", "files too large to read"],
  "not a file": ["entry that isn't a file", "entries that aren't files"],
};

/** Files skipped before checking, counted by why, in the order first met: "3 system files, 1 link". */
export function ignoredLine(ignored: readonly Ignored[]): string | null {
  if (ignored.length === 0) return null;
  const by = new Map<Ignored["why"], number>();
  for (const i of ignored) by.set(i.why, (by.get(i.why) ?? 0) + 1);
  return [...by].map(([why, n]) => count(n, ...WHY[why])).join(", ");
}
