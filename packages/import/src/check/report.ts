import { plainReason } from "../reasons.ts";
import type { ImportBundle, LinkCount, Outcome, ReportItem } from "../types.ts";

/**
 * The import check's report (docs/design/partner-demo.md, 1b): what a team reads after running an export through the
 * importer, built from the bundle alone. It writes nothing and keeps nothing.
 */

export type Summary = {
  readerVersion: string;
  /** Pages read from files; the importer also makes a page for each folder, counted apart. */
  pages: number;
  folders: number;
  databases: { name: string; path: string; rows: number; columns: number }[];
  attachments: number;
  /** Links between pages: those that work, and those that point to nothing here. Absent from older reports. */
  links?: LinkCount;
  /** Occurrences by outcome, summed over every report item. */
  outcomes: Record<Outcome, number>;
  /** The share of occurrences that carried over exactly, from 0 to 1; 1 when there are none. */
  exactShare: number;
};

export type Change = {
  outcome: Exclude<Outcome, "exact">;
  /** The reader constructs grouped here, which share a plain name and reason. */
  constructs: string[];
  /** What the construct is, in plain words. */
  label: string;
  /** What happened to it, in plain words; null when the item gave no reason. */
  plain: string | null;
  /** The stored technical reasons merged here, each once, for "details". */
  details: string[];
  count: number;
  files: string[];
  samples: { file: string; lines: number[] }[];
  excerpts: string[];
};

/** Excerpts kept for one kind of change: thousands of files can have the same one. */
const MAX_EXCERPTS = 500;

export type Column = { name: string; type: string; confidence: "certain" | "needs-confirmation"; candidates: string[]; note: string | null };

export type CheckReport = {
  summary: Summary;
  /** Approximate, skipped and failed items, worst first, then by how often they occur. */
  changes: Change[];
  databases: { name: string; path: string; columns: Column[] }[];
  exact: { constructs: string[]; label: string; count: number }[];
};

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const OUTCOMES: readonly Outcome[] = ["exact", "approximate", "skipped", "failed"];
const SEVERITY: Record<Outcome, number> = { failed: 0, skipped: 1, approximate: 2, exact: 3 };

/** Plain names for the constructs the readers report. Anything else is named by a rule below, never shown raw. */
const LABELS: Record<string, string> = {
  path: "file names",
  folder: "folders",
  file: "files",
  encoding: "text encoding",
  nesting: "deeply nested content",
  "table-cell-content": "content inside table cells",
  heading: "headings",
  paragraph: "paragraphs",
  text: "text",
  emphasis: "italic text",
  strong: "bold text",
  delete: "struck-through text",
  inlineCode: "inline code",
  break: "line breaks",
  blockquote: "quotes",
  code: "code blocks",
  thematicBreak: "dividers",
  list: "lists",
  listItem: "list items",
  table: "tables",
  tableRow: "table rows",
  tableCell: "table cells",
  link: "links",
  image: "images",
  html: "embedded HTML",
  definition: "link definitions",
  footnoteDefinition: "footnotes",
  footnoteReference: "footnote markers",
  yaml: "page properties",
  "yaml-tag": "typed property values",
  "yaml-value": "property values",
  "yaml-key": "property names",
  "yaml-comment": "comments in page properties",
  header: "column names",
  delimiter: "column separators",
  "csv-quote": "quoted cells",
  row: "rows",
  "formula-text": "spreadsheet formulas",
  styling: "colors and styling",
  hidden: "hidden content",
  "hidden-note": "hidden notes",
  math: "math",
  "block-label": "line labels",
  attachment: "files",
  "csv-brackets": "linked cells",
  comment: "HTML comments",
  cdata: "raw data sections",
};

/** HTML elements, named by what they hold. */
const HTML_LABELS: Record<string, string> = {
  h1: "headings", h2: "headings", h3: "headings", h4: "headings", h5: "headings", h6: "headings",
  p: "paragraphs", br: "line breaks", hr: "dividers", blockquote: "quotes", pre: "code blocks", code: "inline code",
  ul: "lists", ol: "lists", li: "list items", dl: "lists", dt: "list items", dd: "list items",
  table: "tables", thead: "tables", tbody: "tables", tfoot: "tables", tr: "table rows", td: "table cells", th: "table cells",
  caption: "table captions", colgroup: "table column settings", col: "table column settings",
  a: "links", img: "images", strong: "bold text", b: "bold text", em: "italic text", i: "italic text", u: "underlined text",
  s: "struck-through text", del: "struck-through text", strike: "struck-through text", mark: "highlighted text",
  details: "toggles", summary: "toggles", title: "page titles", style: "styles", script: "scripts", noscript: "content for browsers without scripts",
  div: "page layout", span: "page layout", section: "page layout", article: "page layout", main: "page layout", header: "page layout", footer: "page layout", nav: "page layout", aside: "page layout",
  input: "form fields", select: "form fields", textarea: "form fields", button: "form fields", form: "forms", label: "form labels",
  iframe: "embedded frames", video: "videos", audio: "audio", object: "embedded objects", embed: "embedded objects", svg: "drawings", canvas: "drawings",
  html: "pages", head: "page settings", body: "pages", meta: "page settings", link: "page settings", base: "page settings",
};

const HTML_TAG = /^[a-z][a-z0-9]*$/;

/** A construct's plain name: from the table, a database column's type, or an HTML element's tag. */
export function constructLabel(construct: string): string {
  const known = LABELS[construct];
  if (known !== undefined) return known;
  if (construct.startsWith("column:")) return `${construct.slice("column:".length)} columns`;
  const html = HTML_LABELS[construct];
  if (html !== undefined) return html;
  if (HTML_TAG.test(construct)) return `<${construct}> elements`;
  return "other content";
}

function summarize(bundle: ImportBundle): Summary {
  const outcomes: Record<Outcome, number> = { exact: 0, approximate: 0, skipped: 0, failed: 0 };
  for (const item of bundle.report.items) outcomes[item.outcome] += item.count;
  const total = OUTCOMES.reduce((sum, outcome) => sum + outcomes[outcome], 0);
  return {
    readerVersion: bundle.readerVersion,
    pages: bundle.pages.filter((page) => page.sourceHash !== null).length,
    folders: bundle.pages.filter((page) => page.sourceHash === null).length,
    databases: bundle.databases.map((db) => ({ name: db.name, path: db.path, rows: db.rows.length, columns: db.columns.length })),
    attachments: bundle.attachments.length,
    ...(bundle.report.links === undefined ? {} : { links: bundle.report.links }),
    outcomes,
    exactShare: total === 0 ? 1 : outcomes.exact / total,
  };
}

// Items read the same to a team when their outcome, plain name and plain reason match: an <h5> and a Markdown
// heading past level 3 are one change.
const groupKey = (item: ReportItem) => JSON.stringify([item.outcome, constructLabel(item.construct), item.code === undefined ? (item.reason ?? null) : plainReason(item.code)]);

function changesOf(items: readonly ReportItem[]): Change[] {
  const groups = new Map<string, Change>();
  for (const item of items) {
    if (item.outcome === "exact") continue;
    const key = groupKey(item);
    let change = groups.get(key);
    if (change === undefined) {
      change = {
        outcome: item.outcome,
        constructs: [],
        label: constructLabel(item.construct),
        plain: item.code === undefined ? null : plainReason(item.code),
        details: [],
        count: 0,
        files: [],
        samples: [],
        excerpts: [],
      };
      groups.set(key, change);
    }
    change.count += item.count;
    if (!change.constructs.includes(item.construct)) change.constructs.push(item.construct);
    if (item.reason !== undefined && !change.details.includes(item.reason)) change.details.push(item.reason);
    if (!change.files.includes(item.file)) change.files.push(item.file);
    if (item.sampleLines.length > 0) change.samples.push({ file: item.file, lines: [...item.sampleLines] });
    for (const excerpt of item.preserved ?? []) if (change.excerpts.length < MAX_EXCERPTS) change.excerpts.push(excerpt);
  }
  return [...groups.values()].sort((a, b) => SEVERITY[a.outcome] - SEVERITY[b.outcome] || b.count - a.count || cmp(a.label, b.label) || cmp(a.plain ?? "", b.plain ?? ""));
}

function exactOf(items: readonly ReportItem[]): CheckReport["exact"] {
  const byLabel = new Map<string, { constructs: string[]; count: number }>();
  for (const item of items) {
    if (item.outcome !== "exact") continue;
    const label = constructLabel(item.construct);
    const entry = byLabel.get(label) ?? { constructs: [], count: 0 };
    if (!entry.constructs.includes(item.construct)) entry.constructs.push(item.construct);
    entry.count += item.count;
    byLabel.set(label, entry);
  }
  return [...byLabel]
    .map(([label, { constructs, count }]) => ({ constructs: constructs.sort(), label, count }))
    .sort((a, b) => b.count - a.count || cmp(a.label, b.label));
}

/** The report for a bundle. */
export function checkReport(bundle: ImportBundle): CheckReport {
  return {
    summary: summarize(bundle),
    changes: changesOf(bundle.report.items),
    databases: bundle.databases.map((db) => ({
      name: db.name,
      path: db.path,
      columns: db.columns.map((column) => ({ name: column.property.name, type: column.property.type, confidence: column.confidence, candidates: [...column.candidates], note: column.note ?? null })),
    })),
    exact: exactOf(bundle.report.items),
  };
}
