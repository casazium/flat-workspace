import type { LinkTarget } from "./build.ts";
import type { Reason, ReasonCode } from "./reasons.ts";
import type { Property, PropertyType } from "@workspace/schema";

/** The importer's intermediate form (docs/design/open-format-readers.md, section 4). */

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/**
 * A file to import: its bytes, or, for a file the host chose not to read (the browser counts attachments by size and
 * never reads them, import-check plan section 3), only its size. A page or table must be read; an unread one is
 * reported as not read.
 */
export type InputFile = { path: string; bytes: Uint8Array; size?: never } | { path: string; size: number; bytes?: never };
export type ImportInput = InputFile[];

export type Outcome = "exact" | "approximate" | "skipped" | "failed";

export type ReportItem = {
  file: string;
  construct: string;
  outcome: Outcome;
  count: number;
  sampleLines: number[];
  reason?: string;
  /** The reason's stable code; its plain sentence is in reasons.ts. */
  code?: ReasonCode;
  preserved?: string[];
};

/**
 * `links` counts links between pages, and links meant to be ones: those that work, and those that point to nothing
 * here. Absent from reports kept before it was counted.
 */
export type ImportReport = { items: ReportItem[]; links?: LinkCount };
export type LinkCount = { working: number; broken: number };

export type FrontMatterValue = { value: JsonValue; raw: string | null };

export type ProseMirrorJson = { type: string; attrs?: Record<string, unknown>; content?: ProseMirrorJson[]; marks?: { type: string; attrs?: Record<string, unknown> }[]; text?: string };

export type ImportPage = {
  id: string;
  path: string;
  parentId: string | null;
  title: string;
  properties: Record<string, FrontMatterValue>;
  doc: ProseMirrorJson;
  sourceHash: string | null;
  outputHash: string;
};

export type ImportColumn = {
  property: Property;
  confidence: "certain" | "needs-confirmation";
  candidates: PropertyType[];
  note?: string;
};

export type ImportRow = { id: string; raw: string[]; values: (JsonValue | null)[] };

export type ImportDatabase = {
  id: string;
  path: string;
  parentId: string | null;
  name: string;
  sourceHash: string;
  outputHash: string;
  columns: ImportColumn[];
  rows: ImportRow[];
};

/** `contentHash` is null for an attachment the host counted by size without reading it. */
export type ImportAttachment = { id: string; path: string; bytes: number; contentHash: string | null };

export type ImportBundle = {
  readerVersion: string;
  pages: ImportPage[];
  databases: ImportDatabase[];
  attachments: ImportAttachment[];
  report: ImportReport;
};

/** Inline content before links are resolved. A `link` object is shared by every piece of one link. */
export type LinkRef = {
  href: string;
  title: string | null;
  /** What it points to, when that is already settled (brackets.ts). */
  target?: LinkTarget;
  /** What was left out of it, for the report. */
  note?: LinkNote;
};
export type LinkNote = { reason: Reason; preserved?: string };
export type MarkName = "bold" | "italic" | "underline" | "strike" | "inlineCode";
export type Inline =
  | { k: "text"; text: string; marks: MarkName[]; link?: LinkRef }
  | { k: "break"; link?: LinkRef }
  | { k: "image"; src: string; alt: string; title: string | null; link?: LinkRef; target?: LinkTarget; note?: LinkNote }
  /**
   * A name in double brackets (readers/signs.ts), and how its text reads without them. brackets.ts turns it into a
   * link or an image, or back into `ordinary`, before the page is built.
   */
  | { k: "bracket"; raw: string; embed: boolean; ordinary: Inline[]; line: number | undefined };

/** `align` is the column alignment the source gave the cell, if any. */
export type TableCell = { header: boolean; blocks: Block[]; align?: "left" | "center" | "right" };

/** Blocks before links are resolved. Readers produce these; build.ts turns them into valid documents. */
export type Block =
  | { k: "paragraph"; children: Inline[] }
  | { k: "heading"; level: 1 | 2 | 3; children: Inline[] }
  | { k: "list"; ordered: boolean; start: number; items: Block[][] }
  | { k: "todo"; checked: boolean; children: Block[] }
  | { k: "toggle"; children: Block[] }
  | { k: "quote"; children: Block[] }
  | { k: "callout"; children: Block[]; icon?: string }
  | { k: "code"; language: string | null; text: string }
  | { k: "divider" }
  | { k: "table"; rows: TableCell[][] };

export type ParsedPage = {
  kind: "page";
  path: string;
  title: string;
  properties: Record<string, FrontMatterValue>;
  blocks: Block[];
  report: ReportItem[];
};

export type ParsedDatabase = {
  kind: "database";
  path: string;
  name: string;
  columns: ImportColumn[];
  rows: ImportRow[];
  report: ReportItem[];
};

export type ParsedFile = ParsedPage | ParsedDatabase;
export type Format = "markdown" | "html" | "csv";
export type ParseJob = { path: string; format: Format; bytes: Uint8Array };

/** A file exceeded a deterministic limit or can't be parsed: the runner keeps its source as a fallback. */
export class ReaderLimit extends Error {
  override name = "ReaderLimit";
}
