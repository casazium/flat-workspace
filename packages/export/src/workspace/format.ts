import type { Property, View } from "@workspace/schema";

/**
 * The whole-workspace export's format (docs/design/workspace-export.md): what the writer here produces and the reader
 * in packages/import takes back. Markdown, CSV and YAML are for people; `_exact` holds the same workspace exactly, in
 * our own schema, for the way back. Everything here is plain data, so both sides agree on it without sharing code.
 */

export const FORMAT = "flat-workspace-export";
/** Bumped when a reader of an earlier version couldn't read what the writer now writes. */
export const FORMAT_VERSION = 1;

export const MANIFEST = "workspace.yaml";
export const EXACT_DIR = "_exact";
export const FILES_DIR = "_files";
/** Names the tree's files never take, compared case-insensitively. */
export const RESERVED = [MANIFEST, EXACT_DIR, FILES_DIR] as const;

/** An `_exact` file of JSON lines holds at most this many bytes before the next one starts. */
export const SHARD_BYTES = 64 * 1024 * 1024;

/** The `_exact` files' kinds: `<kind>-0001.jsonl`, `<kind>-0002.jsonl`, … */
export const SHARDS = ["pages", "databases", "comments", "files", "hashes"] as const;
export type Shard = (typeof SHARDS)[number];
export const shardName = (kind: Shard, n: number): string => `${EXACT_DIR}/${kind}-${String(n).padStart(4, "0")}.jsonl`;

/** The clock and zone formula values were computed with: workspaces have no time zone yet (decision 0049). */
export const ZONE = "UTC";

export type PageKind = "page" | "database" | "row";

/** A page, database or row, without its body. Rows are pages of kind "row" whose parent is their database. */
export type ExportPage = {
  readonly id: string;
  readonly parentId: string | null;
  readonly kind: PageKind;
  readonly title: string;
  readonly icon: string | null;
  readonly sortKey: string;
  /** In the exporter's own Private section. */
  readonly private: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
};

export type ExportPerson = { readonly id: string; readonly name: string };

export type ExportAttachment = {
  readonly id: string;
  /** The page the file belongs to, which decides who may open it. */
  readonly pageId: string;
  readonly name: string;
  readonly mediaType: string;
  readonly size: number;
  readonly sha256: string;
};

export type ExportProperty = { readonly position: string; readonly property: Property };
export type ExportFormula = { readonly propertyId: string; readonly languageVersion: number; readonly source: string; readonly disabled: boolean };
export type ExportView = { readonly position: string; readonly view: View };
export type ExportRow = { readonly id: string; readonly cells: Readonly<Record<string, unknown>>; readonly unconverted: Readonly<Record<string, unknown>> };
/** A relation's edge as its own property holds it; the server writes the backlink's mirror, so mirrors aren't exported. */
export type ExportEdge = { readonly id: string; readonly propertyId: string; readonly fromRow: string; readonly toRow: string };

export type ExportDatabase = {
  readonly id: string;
  readonly properties: readonly ExportProperty[];
  readonly formulas: readonly ExportFormula[];
  readonly views: readonly ExportView[];
  readonly rows: readonly ExportRow[];
  readonly edges: readonly ExportEdge[];
};

export type ExportComment = {
  readonly id: string;
  /** null when the author's account is gone; their name is kept. */
  readonly authorId: string | null;
  readonly authorName: string;
  readonly createdAt: string;
  readonly editedAt: string | null;
  /** The reply in our comment schema (packages/editor's comment.ts), as JSON. */
  readonly body: unknown;
};

export type ExportThread = {
  readonly id: string;
  /** The block it is anchored to; null for a thread on the page as a whole. */
  readonly blockId: string | null;
  /** Character offsets within the block's text, resolved from the anchor at export; null when it has none. */
  readonly start: number | null;
  readonly end: number | null;
  readonly quote: string;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly comments: readonly ExportComment[];
};

/** One line of `pages-*.jsonl`: the page and its body in our schema, or null when it has none. */
export type PageRecord = { readonly page: ExportPage; readonly doc: unknown; readonly path: string | null };
/** One line of `comments-*.jsonl`. */
export type CommentsRecord = { readonly pageId: string; readonly threads: readonly ExportThread[] };
/** One line of `files-*.jsonl`: an attachment and where its bytes are in the archive. */
export type FileRecord = { readonly attachment: ExportAttachment; readonly path: string };
/** One line of `hashes-*.jsonl`: a file people may edit, and its SHA-256 as written, to notice edits. */
export type HashRecord = { readonly path: string; readonly sha256: string; readonly of: { readonly kind: "page" | "csv" | "schema"; readonly id: string } };

/** `workspace.yaml`: what the export is, for people and for the reader. */
export type Manifest = {
  readonly format: typeof FORMAT;
  readonly version: number;
  readonly workspace: { readonly id: string; readonly name: string };
  readonly exportedAt: string;
  readonly exportedBy: ExportPerson;
  /** The moment and zone TODAY and NOW were read at, for the CSVs' computed values. */
  readonly clock: { readonly now: string; readonly zone: string };
  readonly people: readonly ExportPerson[];
  readonly counts: { readonly pages: number; readonly databases: number; readonly rows: number; readonly files: number; readonly comments: number };
  /** Kinds of data left out, in words. Never a count of what the exporter can't see. */
  readonly leftOut: readonly string[];
  /** Files left out (failed or awaiting the malware scan), by name, from pages in the export. */
  readonly filesLeftOut: readonly string[];
};
