import { parseDoc } from "@workspace/editor";
import { bracketedCell, folderDatabases, NULL_TOKEN, parsePercent, readCell, readingType, type ImportBundle, type ImportColumn, type ImportDatabase, type ImportPage, type JsonValue, type ProseMirrorJson, type ReadingKey } from "@workspace/import";
import type { Property, View } from "@workspace/schema";
import { MAX_TEXT } from "@workspace/schema/cells";
import { keyAfter } from "@workspace/schema/order";
import { createHash } from "node:crypto";
import { MAX_TITLE } from "../upload/changes.ts";
import { MAX_ROWS } from "../upload/databases.ts";
import { hashOp, type Op, type Table } from "../upload/parse.ts";
import type { Place } from "./after.ts";
import type { OursChoices } from "./ours.ts";

/**
 * What an import job writes, worked out from the importer's bundle and the member's choices before anything is
 * written (docs/design/m4-import.md, "What gets written"; decision 0061). Everything here is pure and deterministic:
 * the same bundle, choices and job id give the same batches, ids and operations every time, so a job that stops and
 * resumes writes exactly what it would have, and an operation the ledger already holds is recognized as a retry.
 *
 * Every id is the importer's id hashed with the job's, so two imports of the same export get different ids, and
 * links between imported pages are written with their final ids from the start: no second pass rewrites them.
 *
 * A re-import (the same source key; M4 PR 4, decision 0063) is planned against `Earlier`, what earlier imports of the
 * export wrote and how it stands now, read once when the job starts: a path written before keeps its page, an
 * unchanged one is skipped, a changed page's body is replaced through the sync service unless it was edited since,
 * and a changed table's rows are matched and updated cell by cell, a cell edited in the workspace since left as it is.
 * Those last two are decided when the batch is written (`Batch.replaces` and `Batch.guards`), the moment they're checked.
 */

/** Operations per batch, each batch one transaction. A page brings its body; a row is two operations. */
export const BATCH_OPS = 500;
export const BATCH_PAGES = 200;

/** A column as the readers typed it, or read again one of the ways the member may choose (decision 0062). */
export type ColumnChoice = "inferred" | ReadingKey;
/**
 * How a table becomes a database. A folder of pages sharing front matter (decision 0063) is a database only with `as`
 * "database"; its row titles are always its pages' titles.
 */
export type DatabaseChoice = { title: number | null; columns: ColumnChoice[]; as?: "database" | "pages" };
/** Where the import's top-level pages go, and the sort key of the last page already there (null if none). */
export type Destination = { workspaceId: string; parentId: string | null; scope: "workspace" | "private"; afterKey: string | null };
/**
 * What the start route fixes once, so a resumed job plans exactly what it started with. `beside` names the changed
 * pages, edited in the workspace since, that the member asked to have imported again as new pages beside them.
 */
export type Choices = { databases: Record<string, DatabaseChoice>; destination: Destination; beside?: string[]; ours?: OursChoices };

/**
 * A database's columns as an import wrote them: each column's name, property and reading, and the title column.
 * `percent` says of a number column read as found whether its cells were written as "45%", stored as 0.45. It is
 * absent in the records of imports made before that, which stored 45.
 */
export type WrittenColumns = { title: string | null;
  /** Set where `title` is null only because the export lost the column its rows were titled by (decision 0199). */
  titleWas?: string; columns: { name: string; property: string; choice: ColumnChoice; type: string; percent?: boolean }[] };
/** What an earlier import of the export wrote at a path, and how it stands now. */
export type EarlierItem = {
  kind: "page" | "database";
  pageId: string;
  /** The page's parent and title now. */
  parentId: string | null;
  title: string;
  /** The title the import wrote; absent when it isn't known, as before it was recorded (decision 0153). */
  writtenTitle?: string | null;
  trashed: boolean;
  sourceHash: string | null;
  outputHash: string;
  bodyHash: string | null;
  columns: WrittenColumns | null;
};
/** A row an earlier import wrote: its place in the export, its title and its cells as written. */
export type EarlierRow = { pageId: string; position: number; title: string; cells: Record<string, JsonValue> };
/** Everything a re-import plans against, read when it starts. */
export type Earlier = {
  items: Record<string, EarlierItem>;
  /** By database path, in position order. */
  rows: Record<string, EarlierRow[]>;
  /** By page id: the last sort key among its children (pages, or a database's rows). */
  lastKeys: Record<string, string | null>;
  /** By database page id: the last property position. */
  lastPositions: Record<string, string | null>;
  /** The properties of the databases written before, as they are now, by id: deleted or retyped since, or not. */
  properties: Record<string, Property>;
};
export const NO_EARLIER: Earlier = { items: {}, rows: {}, lastKeys: {}, lastPositions: {}, properties: {} };

export type BodyWrite = { pageId: string; doc: ProseMirrorJson; hash: string };
export type AttachmentWrite = { id: string; path: string; pageId: string; name: string };
/** The record a re-import reads; `bodyHash` null for a database, or for a page whose body this job doesn't replace. */
export type ItemWrite = { path: string; kind: "page" | "database"; pageId: string; sourceHash: string | null; outputHash: string; bodyHash: string | null; columns?: WrittenColumns; title?: string };
/** Why a page's title stays when the export has another. */
export const TITLE_KEPT = "its name here differs from the one in the export; it's kept as it is here";
/** A row's record: its database's path, its place in the export, and its cells as the export has them now. */
export type RowWrite = { path: string; pageId: string; position: number; title: string; cells: Record<string, JsonValue> };
/** A page written before whose body the export changed: replaced if it still reads as `expected` (what was written). `titleKept`: its name here stays, though the export's differs. */
export type ReplaceWrite = { pageId: string; path: string; title: string; expected: string | null; doc: ProseMirrorJson; hash: string; titleKept?: true };
/**
 * Operations written only if what they change wasn't changed in the workspace since: a title, only if the page's body
 * was replaced and it still has the title it had when this was planned (`from`); a cell, only if it still holds what
 * the import wrote (`written`, by property).
 */
export type Guard =
  | { opId: string; kind: "replaced"; pageId: string; path: string; from: string }
  | { opId: string; kind: "cells"; rowId: string; path: string; label: string; written: Record<string, JsonValue | null>; names: Record<string, string> };
/**
 * A comment thread an import of an export writes (decision 0119), on a page of the same batch. Its range is offsets in
 * its block; the anchors are encoded when the batch is written, against the body it stores.
 */
export type ThreadWrite = {
  id: string;
  pageId: string;
  /** The page's title, for the result. */
  title: string;
  blockId: string;
  start: number | null;
  end: number | null;
  quote: string;
  resolvedAt: string | null;
  comments: { id: string; body: unknown }[];
};
export type Batch = { ops: Op[]; bodies: BodyWrite[]; attachments: AttachmentWrite[]; items: ItemWrite[]; rows: number; rowRecords: RowWrite[]; replaces: ReplaceWrite[]; guards: Guard[]; threads?: ThreadWrite[];
  /** Formulas an export had turned off, kept off: no op turns one off, as only an admin may (decision 0119). */
  disabled?: string[] };
/** Something the bundle had that this job won't write, and why, for the result report. */
export type Left = { path: string; what: "page" | "database" | "attachment"; why: string;
  /** The page is as it was here: nothing of the export's went into it. Others named here were written, but for something. */
  asItWas?: true };
/** A page or database the job puts straight under its destination, for the result's links. */
export type Made = { id: string; title: string; kind: "page" | "database" };
/** What a re-import found already there: unchanged items skipped, and changes it will try to write. */
export type Changes = { unchanged: number; pages: number; rows: number };
export type Plan = {
  batches: Batch[];
  left: Left[];
  counts: { pages: number; databases: number; rows: number; attachments: number };
  changes: Changes;
  top: Made[];
  /** By path in the export: where each file went. An export of ours has none (decision 0119). */
  places?: Map<string, Place>;
};

const hashed = (jobId: string, id: string, length: number): string => createHash("sha256").update(`${jobId}\u0000${id}`).digest("base64url").slice(0, length);
/** Ids in the workspace for the importer's ids: pages and rows like the app's own, properties as the schema requires. */
export const pageIdFor = (jobId: string, id: string): string => `p${hashed(jobId, id, 22)}`;
/**
 * A table's row: the table's part, then the row's place in it, so a device that stores them in order adds to the end of
 * its indexes instead of writing all over them (decision 0210). The end is hashed, so no id gives away the next row's.
 * Nothing else in a CSV's plan names its rows. In an export of ours everything does, so a job that says `rowsInOrder`
 * (`ours.ts`) counts on this exact form: a new one needs a new choice, or imports under way stop (decision 0211).
 */
export const rowIdFor = (jobId: string, databaseId: string, place: number): string =>
  `p${hashed(jobId, `rows:${databaseId}`, 8)}${String(place).padStart(6, "0")}${hashed(jobId, `row:${databaseId}:${place}`, 8)}`;
export const propertyIdFor = (jobId: string, id: string): string => `p_${hashed(jobId, id, 22)}`;
export const attachmentIdFor = (jobId: string, id: string): string => `a_${hashed(jobId, id, 24)}`;
const viewIdFor = (jobId: string, id: string): string => `v${hashed(jobId, `${id}:table`, 22)}`;

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
/** JSON with sorted keys: the hash of a body as written, which a re-import compares with the page's body then. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * The hash a body is recorded and compared by: of the document as our schema reads it, so a body written, stored and
 * read back hashes the same. A document the schema refuses is hashed as given (the writer replaces it anyway).
 */
export function bodyHashOf(doc: unknown): string {
  try {
    return sha256(canonicalJson(parseDoc(doc).toJSON()));
  } catch {
    return sha256(canonicalJson(doc));
  }
}

const cut = (text: string, max: number): string => (text.length <= max ? text : [...text].slice(0, max).join("").slice(0, max));

/** The choices the preview offers before the member changes any: inferred types, the first text column as the title. */
export function defaultChoice(database: Pick<ImportDatabase, "columns">): DatabaseChoice {
  const columns = database.columns.map((): ColumnChoice => "inferred");
  const title = database.columns.findIndex((c) => c.property.type === "text");
  return { title: title === -1 ? null : title, columns };
}

/** Why a database can't be imported as it is, or null. */
export function databaseRefusal(database: Pick<ImportDatabase, "rows">): string | null {
  return database.rows.length > MAX_ROWS ? `it has ${database.rows.length} rows; a database holds at most ${MAX_ROWS}` : null;
}

type IdMap = { page: (id: string) => string | undefined; attachment: (id: string) => string | undefined };

/**
 * A page's body for the workspace: links to imported pages and databases and their attachments renamed to the ids
 * written; a link whose target wasn't written becomes text naming it, so nothing points at a page that isn't there.
 */
export function remapDoc(doc: ProseMirrorJson, ids: IdMap, used: Set<string>): ProseMirrorJson {
  const visit = (node: ProseMirrorJson): ProseMirrorJson[] => {
    const attrs = node.attrs;
    if (node.type === "pageLink" && attrs !== undefined) {
      const target = ids.page(String(attrs["pageId"]));
      if (target === undefined) return [{ type: "paragraph", attrs: { id: attrs["id"] ?? null }, content: [{ type: "text", text: "(a page that wasn't imported)" }] }];
      return [{ ...node, attrs: { ...attrs, pageId: target } }];
    }
    if (node.type === "mention" && attrs !== undefined && attrs["kind"] === "page") {
      const target = ids.page(String(attrs["targetId"]));
      if (target === undefined) return [{ type: "text", text: "(a page that wasn't imported)" }];
      return [{ ...node, attrs: { ...attrs, targetId: target } }];
    }
    if ((node.type === "image" || node.type === "file") && attrs !== undefined && typeof attrs["attachmentId"] === "string") {
      const target = ids.attachment(attrs["attachmentId"]);
      if (target === undefined) return [{ type: "paragraph", attrs: { id: attrs["id"] ?? null }, content: [{ type: "text", text: "(a file that wasn't imported)" }] }];
      used.add(attrs["attachmentId"]);
      return [{ ...node, attrs: { ...attrs, attachmentId: target } }];
    }
    if (node.content === undefined) return [node];
    return [{ ...node, content: node.content.flatMap(visit) }];
  };
  return visit(doc)[0]!;
}

/** Front matter on a page that isn't a database row: kept as a two-column table at the top, so nothing is dropped. */
export function frontMatterTable(page: Pick<ImportPage, "properties">): ProseMirrorJson | null {
  const entries = Object.entries(page.properties);
  if (entries.length === 0) return null;
  const cell = (text: string, header = false): ProseMirrorJson => ({
    type: "tableCell",
    attrs: { header },
    content: [{ type: "paragraph", ...(text === "" ? {} : { content: [{ type: "text", text: cut(text, MAX_TEXT) }] }) }],
  });
  const shown = (value: { value: JsonValue; raw: string | null }) => value.raw ?? (typeof value.value === "string" ? value.value : JSON.stringify(value.value));
  return {
    type: "table",
    attrs: { id: "frontmatter" },
    content: [
      { type: "tableRow", content: [cell("Property", true), cell("Value", true)] },
      ...entries.map(([key, value]): ProseMirrorJson => ({ type: "tableRow", content: [cell(key), cell(shown(value))] })),
    ],
  };
}

const op = (table: Table, id: string, data: Record<string, unknown>, opId: string, kind: "PUT" | "PATCH" = "PUT", props?: string[]): Op => {
  const base = { op: kind, table, id, data, ...(props === undefined ? {} : { props }) };
  // createdAt is set when the batch is sent: it isn't part of the hash, so a resent batch is the same operations.
  return { ...base, opId, createdAt: 0, hash: hashOp(base) };
};

/** The property a column becomes, under `id`. */
function propertyFor(id: string, column: ImportColumn, choice: ColumnChoice): Property {
  if (choice === "inferred") return { ...column.property, id } as Property;
  const base = { id, name: column.property.name, version: 0, deletedAt: null };
  const type = readingType(choice);
  return type === "number" ? { ...base, type, format: "plain" } : { ...base, type };
}

const isPercent = (property: Property): boolean => property.type === "number" && property.format === "percent";

/**
 * Whether a column written before had its cells as "45%". Records from before that was noted don't say, so where the
 * column shows percentages: when the file has a sign now, or a number over 1 was stored, as that import did for 45%.
 * Undefined when it can't be told.
 */
function signed(was: WrittenColumns["columns"][number], now: Property, database: ImportDatabase, column: number, rows: readonly EarlierRow[]): boolean | undefined {
  if (was.percent !== undefined || !isPercent(now) || was.choice !== "inferred") return was.percent;
  return database.rows.some((r) => parsePercent((r.raw[column] ?? "").trim()) !== null) || rows.some((r) => Math.abs(Number(r.cells[was.property] ?? 0)) > 1);
}

/** The option with this name, or one made from `[[Name]]` before such cells were read as names (decision 0152). */
const optionNamed = (options: readonly { id: string; name: string }[], name: string): string | undefined => (options.find((o) => o.name === name) ?? options.find((o) => bracketedCell(o.name) === name))?.id;

/**
 * A cell of a column written before, read for the property it went to as that property is now: by the reading used
 * then; a number or date column found as text this time by the plain reading; a select by its option's name.
 * Undefined when the cell no longer reads that way.
 */
function cellAgain(database: ImportDatabase, row: number, column: number, choice: ColumnChoice, property: Property, percent: boolean | undefined): JsonValue | null | undefined {
  const raw = (database.rows[row]!.raw[column] ?? "").trim();
  const found = database.columns[column]!.property;
  if (property.type === "select") {
    if (raw === "" || NULL_TOKEN.test(raw)) return null;
    return optionNamed(property.options, raw);
  }
  if (property.type === "multiSelect") {
    // A folder's list, as its cell's text: names joined by ", " (an option with ", " in its name is never made).
    if (raw === "" || NULL_TOKEN.test(raw)) return null;
    const ids = raw.split(", ").map((name) => optionNamed(property.options, name.trim()));
    return ids.every((id) => id !== undefined) ? [...new Set(ids)] : undefined;
  }
  if (property.type === "number" && choice === "inferred" && raw !== "" && !NULL_TOKEN.test(raw)) {
    // 45% and 45 aren't the same number: a column written from one doesn't take the other.
    const share = parsePercent(raw);
    if (share !== null) return percent === true || isPercent(property) ? share : undefined;
    if (percent) return undefined;
  }
  if (choice !== "inferred" || found.type === property.type) {
    try {
      return cellFor(database, row, column, choice);
    } catch {
      return undefined;
    }
  }
  const plain: ColumnChoice | null = property.type === "number" ? "number" : property.type === "date" ? "date-ymd" : property.type === "text" ? "text" : null;
  if (plain === null) return undefined;
  const read = readCell(plain, raw);
  return read.ok ? (typeof read.value === "string" ? cut(read.value, MAX_TEXT) : read.value) : undefined;
}

/**
 * A row's cell for a column, as written: the importer's value, or the cell's own text read the chosen way. The
 * preview offers only readings that fit every cell, so one that doesn't means the bundle isn't the one the member saw.
 */
function cellFor(database: ImportDatabase, row: number, column: number, choice: ColumnChoice): JsonValue | null {
  const r = database.rows[row]!;
  // From the cell's own text: a file read before this release and imported after it holds 45 for "45%".
  if (choice === "inferred" && isPercent(database.columns[column]!.property)) return parsePercent((r.raw[column] ?? "").trim());
  if (choice === "inferred") return r.values[column] ?? null;
  const read = readCell(choice, r.raw[column] ?? "");
  if (!read.ok) throw new Error(`${database.path}: row ${row + 1} doesn't fit the reading chosen for column ${column + 1}`);
  return typeof read.value === "string" ? cut(read.value, MAX_TEXT) : read.value;
}

const same = (a: JsonValue | null | undefined, b: JsonValue | null | undefined): boolean => canonicalJson(a ?? null) === canonicalJson(b ?? null);
/** A source written before and unchanged: by its file's hash, or for a folder (no file) by what the readers made. */
const unchanged = (item: EarlierItem, source: { sourceHash: string | null; outputHash: string }): boolean =>
  source.sourceHash !== null ? item.sourceHash === source.sourceHash : item.outputHash === source.outputHash;

/** The folders read as databases this time: those the member chose as databases. */
export function chosenFolders(bundle: ImportBundle, choices: Pick<Choices, "databases">): ImportDatabase[] {
  return folderDatabases(bundle).filter((d) => choices.databases[d.id]?.as === "database");
}

/**
 * Which earlier row each of the export's rows updates: for a table, the row at the same position with the same title,
 * else the first not yet matched with that title; for a folder, the row its page was. Unmatched rows are new.
 * A title imported as `[[Dune]]` before such cells were read as names (decision 0152) is the same row as "Dune".
 */
function matchRows(database: ImportDatabase, earlierRows: readonly EarlierRow[], titles: readonly string[], folderRow: (r: number) => string | undefined): (EarlierRow | undefined)[] {
  const used = new Set<string>();
  const titled = (row: EarlierRow, title: string | undefined) => row.title === title || bracketedCell(row.title) === title;
  const byPage = new Map(earlierRows.map((r) => [r.pageId, r]));
  const byPosition = new Map(earlierRows.map((r) => [r.position, r]));
  const out: (EarlierRow | undefined)[] = database.rows.map((_, r) => {
    const page = folderRow(r);
    if (page !== undefined) {
      const found = byPage.get(page);
      if (found !== undefined) used.add(found.pageId);
      return found;
    }
    const at = byPosition.get(r);
    if (at !== undefined && titled(at, titles[r]) && !used.has(at.pageId)) {
      used.add(at.pageId);
      return at;
    }
    return undefined;
  });
  database.rows.forEach((_, r) => {
    if (out[r] !== undefined || folderRow(r) !== undefined) return;
    const found = earlierRows.find((e) => !used.has(e.pageId) && titled(e, titles[r]));
    if (found !== undefined) {
      used.add(found.pageId);
      out[r] = found;
    }
  });
  return out;
}

/** The plan for a job. `choices.databases` names every table to write; one it leaves out isn't written. */
export function planImport(jobId: string, bundle: ImportBundle, choices: Choices, earlier: Earlier = NO_EARLIER): Plan {
  const left: Left[] = [];
  const folders = chosenFolders(bundle, choices);
  const folderIds = new Set(folders.map((f) => f.id));
  // A folder read as a database: its page and its pages' pages aren't written as pages, but as the database and rows.
  const rowPages = new Map<string, ImportDatabase>();
  for (const folder of folders) for (const row of folder.rows) rowPages.set(row.id, folder);
  const pagesById = new Map(bundle.pages.map((p) => [p.id, p]));
  const pathOf = (importerId: string) => pagesById.get(importerId)?.path ?? bundle.databases.find((d) => d.id === importerId)?.path;
  const tables = bundle.databases.filter((d) => {
    const why = databaseRefusal(d) ?? (choices.databases[d.id] === undefined ? "it wasn't chosen" : null);
    if (why !== null) left.push({ path: d.path, what: "database", why });
    return why === null;
  });
  const databases = [...tables, ...folders];
  const pages = bundle.pages.filter((p) => !folderIds.has(p.id) && !rowPages.has(p.id));

  // What an earlier import wrote at each path keeps its page, if it's still the same kind and not in the trash.
  const skipped = new Set<string>();
  const earlierOf = (importerId: string, kind: "page" | "database"): EarlierItem | undefined => {
    const path = pathOf(importerId);
    const item = path === undefined ? undefined : earlier.items[path];
    return item !== undefined && item.kind === kind ? item : undefined;
  };
  for (const page of pages) {
    const item = earlier.items[page.path];
    if (item === undefined) continue;
    if (item.kind !== "page") {
      left.push({ path: page.path, what: "page", why: "it was imported as a database before; it's left as it is" });
      skipped.add(page.id);
    } else if (item.trashed) {
      left.push({ path: page.path, what: "page", why: "it's in the trash; it's left there" });
      skipped.add(page.id);
    }
  }
  for (const database of databases) {
    const item = earlier.items[database.path];
    if (item === undefined) continue;
    if (item.kind !== "database") {
      left.push({ path: database.path, what: "database", why: "it was imported as pages before; it's left as it is" });
      skipped.add(database.id);
    } else if (item.trashed) {
      left.push({ path: database.path, what: "database", why: "it's in the trash; it's left there" });
      skipped.add(database.id);
    }
  }
  // Pages under something left out are left out with it.
  for (const page of pages) {
    if (page.parentId !== null && skipped.has(page.parentId) && !skipped.has(page.id)) {
      left.push({ path: page.path, what: "page", why: "the page it's in was left out" });
      skipped.add(page.id);
    }
  }

  const written = new Set([...pages.map((p) => p.id), ...databases.map((d) => d.id), ...[...rowPages.keys()]].filter((id) => !skipped.has(id)));
  const idFor = (importerId: string): string => {
    const row = rowPages.get(importerId);
    if (row !== undefined) {
      const item = earlierOf(importerId, "page");
      return item?.pageId ?? pageIdFor(jobId, importerId);
    }
    const item = earlierOf(importerId, folderIds.has(importerId) || bundle.databases.some((d) => d.id === importerId) ? "database" : "page");
    return item !== undefined && !item.trashed ? item.pageId : pageIdFor(jobId, importerId);
  };
  const attachmentsById = new Map(bundle.attachments.map((a) => [a.id, a]));
  const ids: IdMap = {
    page: (id) => (written.has(id) ? idFor(id) : undefined),
    attachment: (id) => (attachmentsById.has(id) ? attachmentIdFor(jobId, id) : undefined),
  };
  const { workspaceId, parentId: destination, scope, afterKey } = choices.destination;
  // Sort keys, by the parent in the workspace (null: the destination): after what's there already.
  const lastKey = new Map<string | null, string | null>();
  const keyUnder = (parent: string | null) => {
    const before = lastKey.has(parent) ? lastKey.get(parent)! : parent === destination ? afterKey : (earlier.lastKeys[parent ?? ""] ?? null);
    const key = keyAfter(before);
    lastKey.set(parent, key);
    return key;
  };
  const parentFor = (importerParent: string | null) => (importerParent === null ? destination : idFor(importerParent));

  const batches: Batch[] = [];
  const empty = (): Batch => ({ ops: [], bodies: [], attachments: [], items: [], rows: 0, rowRecords: [], replaces: [], guards: [] });
  let batch = empty();
  const flush = () => {
    // A batch of records alone (every change left out) is still written: the records move on.
    if (batch.ops.length > 0 || batch.replaces.length > 0 || batch.items.length > 0 || batch.rowRecords.length > 0) batches.push(batch);
    batch = empty();
  };
  const counts = { pages: 0, databases: 0, rows: 0, attachments: 0 };
  const changes: Changes = { unchanged: 0, pages: 0, rows: 0 };
  const top: Made[] = [];
  const places = new Map<string, Place>();
  const stored = new Set<string>();
  const beside = new Set(choices.beside ?? []);
  const pageRow = (id: string, parentId: string | null, title: string, sortKey: string, kind: "page" | "database" | "row") =>
    op("page", id, { workspace_id: workspaceId, parent_id: parentId, scope, title: cut(title, MAX_TITLE), sort_key: sortKey, kind }, `page.${id}`);
  /** A page's body as written, with the attachments it uses stored with the first page using them (decision 0060). */
  const bodyOf = (page: ImportPage, id: string, withFrontMatter: boolean): ProseMirrorJson => {
    const used = new Set<string>();
    const remapped = remapDoc(page.doc, ids, used);
    const table = withFrontMatter ? frontMatterTable(page) : null;
    for (const importerId of used) {
      if (stored.has(importerId)) continue;
      stored.add(importerId);
      const a = attachmentsById.get(importerId)!;
      batch.attachments.push({ id: attachmentIdFor(jobId, importerId), path: a.path, pageId: id, name: a.path.split("/").pop()! });
      counts.attachments++;
    }
    return table === null ? remapped : { ...remapped, content: [table, ...(remapped.content ?? [])] };
  };
  /**
   * A page written before whose source changed: its body replaced, unless edited since. Its title follows the export's
   * only while it's the one the import wrote: a page renamed here keeps its name (decision 0153).
   */
  const replace = (page: ImportPage, item: EarlierItem, doc: ProseMirrorJson) => {
    const hash = bodyHashOf(doc);
    const title = cut(page.title, MAX_TITLE);
    const titleKept = title !== item.title && item.writtenTitle !== item.title && title !== item.writtenTitle;
    batch.replaces.push({ pageId: item.pageId, path: page.path, title: page.title, expected: item.bodyHash, doc, hash, ...(titleKept ? { titleKept } : {}) });
    if (title !== item.title && item.writtenTitle === item.title) {
      const retitle = op("page", item.pageId, { title }, `title.${item.pageId}`, "PATCH");
      batch.ops.push(retitle);
      batch.guards.push({ opId: retitle.opId, kind: "replaced", pageId: item.pageId, path: page.path, from: item.title });
    }
    batch.items.push({ path: page.path, kind: "page", pageId: item.pageId, sourceHash: page.sourceHash, outputHash: page.outputHash, bodyHash: null, title });
    changes.pages++;
  };

  // Pages, parents first (the importer's order), a batch at a time.
  for (const page of pages) {
    if (skipped.has(page.id)) continue;
    if (batch.bodies.length + batch.replaces.length >= BATCH_PAGES) flush();
    const item = earlierOf(page.id, "page");
    if (page.parentId === null) top.push({ id: idFor(page.id), title: cut(page.title, MAX_TITLE), kind: "page" });
    const placed = { id: idFor(page.id), title: cut(page.title, MAX_TITLE), kind: "page" as const };
    if (item !== undefined && unchanged(item, page)) {
      places.set(page.path, { ...placed, wrote: false });
      changes.unchanged++;
      continue;
    }
    places.set(page.path, { ...placed, wrote: true });
    if (item !== undefined && !beside.has(page.path)) {
      replace(page, item, bodyOf(page, item.pageId, true));
      continue;
    }
    // A new page; or, asked for, a changed page's export beside the page edited in the workspace since.
    const id = item === undefined ? pageIdFor(jobId, page.id) : pageIdFor(jobId, `${page.id}:beside`);
    const parent = item === undefined ? parentFor(page.parentId) : item.parentId;
    const title = item === undefined ? page.title : `${page.title} (imported again)`;
    const doc = bodyOf(page, id, true);
    const bodyHash = bodyHashOf(doc);
    if (item !== undefined) places.set(page.path, { id, title: cut(title, MAX_TITLE), kind: "page", wrote: true });
    batch.ops.push(pageRow(id, parent, title, keyUnder(parent), "page"));
    batch.bodies.push({ pageId: id, doc, hash: bodyHash });
    if (item === undefined) batch.items.push({ path: page.path, kind: "page", pageId: id, sourceHash: page.sourceHash, outputHash: page.outputHash, bodyHash, title: cut(title, MAX_TITLE) });
    counts.pages++;
  }
  for (const a of bundle.attachments) if (!stored.has(a.id) && !usedByAPage(bundle, a.id)) left.push({ path: a.path, what: "attachment", why: "no imported page uses it" });

  // Databases: the database page, its properties and a table view in one batch, then its rows.
  for (const database of databases) {
    if (skipped.has(database.id)) continue;
    flush();
    const folder = folderIds.has(database.id);
    const choice = choices.databases[database.id]!;
    const item = earlierOf(database.id, "database");
    const id = idFor(database.id);
    if (database.parentId === null) top.push({ id, title: cut(database.name, MAX_TITLE), kind: "database" });
    const asBefore = item !== undefined && unchanged(item, database);
    places.set(database.path, { id, title: cut(database.name, MAX_TITLE), kind: "database", rows: database.rows.length, wrote: !asBefore });
    if (asBefore) {
      changes.unchanged++;
      continue;
    }
    const titleColumn = folder ? null : item?.columns !== undefined && item.columns !== null ? findColumn(database, item.columns.title) : choice.title;
    const before = new Map((item?.columns?.columns ?? []).map((c) => [c.name, c]));
    // Each column (but the title's): the property it was written to before, as that property is now, or a new one.
    let position: string | null = item === undefined ? null : (earlier.lastPositions[id] ?? null);
    type Column = { c: number; column: ImportColumn; property: string; pick: ColumnChoice; type: string; now: Property | null; percent: boolean | undefined };
    const columns: Column[] = [];
    // Columns left out this time stay recorded, so a later re-import doesn't take them for new ones.
    const leftOut: WrittenColumns["columns"] = [];
    database.columns.forEach((column, c) => {
      if (c === titleColumn) return;
      const was = before.get(column.property.name);
      if (was !== undefined) {
        const now = earlier.properties[was.property];
        if (now === undefined || now.deletedAt !== null) {
          left.push({ path: database.path, what: "database", why: `the column ${column.property.name} was deleted in the workspace; it's left out` });
          leftOut.push(was);
        } else if (now.type !== was.type) {
          left.push({ path: database.path, what: "database", why: `the column ${column.property.name} was changed to another type in the workspace; its cells are left as they are` });
          leftOut.push(was);
        } else {
          columns.push({ c, column, property: was.property, pick: was.choice, type: was.type, now, percent: signed(was, now, database, c, earlier.rows[database.path] ?? []) });
        }
        return;
      }
      const pick = choice.columns[c] ?? "inferred";
      const property = propertyFor(propertyIdFor(jobId, column.property.id), column, pick);
      position = keyAfter(position);
      batch.ops.push(op("database_property", property.id, { database_id: id, position, property }, `prop.${property.id}`));
      columns.push({ c, column, property: property.id, pick, type: property.type, now: null, percent: pick === "inferred" && property.type === "number" ? isPercent(property) : undefined });
    });
    for (const [name] of before) if (!database.columns.some((c) => c.property.name === name)) left.push({ path: database.path, what: "database", why: `the column ${name} is no longer in the export; its cells are kept` });
    if (item === undefined) {
      batch.ops.unshift(pageRow(id, parentFor(database.parentId), database.name, keyUnder(parentFor(database.parentId)), "database"));
      const view: View = { id: viewIdFor(jobId, database.id), databaseId: id, name: "Table", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] };
      batch.ops.push(op("database_view", view.id, { database_id: id, position: keyAfter(null), view }, `view.${view.id}`));
      counts.databases++;
    }
    const titleWas = titleColumn === null ? (item?.columns?.title ?? item?.columns?.titleWas) : undefined;
    const written: WrittenColumns = {
      title: titleColumn === null ? null : database.columns[titleColumn]!.property.name,
      ...(titleWas === undefined ? {} : { titleWas }),
      columns: [
        ...columns.map(({ column, property, pick, type, percent }) => ({ name: column.property.name, property, choice: pick, type, ...(percent === undefined ? {} : { percent }) })),
        ...leftOut,
        // Columns no longer in the export, too: they may come back.
        ...[...before.values()].filter((w) => !database.columns.some((c) => c.property.name === w.name)),
      ],
    };
    batch.items.push({ path: database.path, kind: "database", pageId: id, sourceHash: database.sourceHash, outputHash: database.outputHash, bodyHash: null, columns: written });
    flush();

    const titles = database.rows.map((r, i) => (folder ? (pagesById.get(r.id)?.title ?? "") : titleColumn === null ? "" : String(cellFor(database, i, titleColumn, "text") ?? "")));
    const earlierRows = earlier.rows[database.path] ?? [];
    const matched = item === undefined ? database.rows.map(() => undefined) : matchRows(database, earlierRows, titles, (r) => (folder ? earlierOf(database.rows[r]!.id, "page")?.pageId : undefined));
    let unread = 0;
    let empty = 0;
    const perBatch = Math.min(Math.floor(BATCH_OPS / 2), folder ? BATCH_PAGES : Number.POSITIVE_INFINITY);
    for (let start = 0; start < database.rows.length; start += perBatch) {
      const created: Op[] = [];
      const values: Op[] = [];
      for (let r = start; r < Math.min(start + perBatch, database.rows.length); r++) {
        const source = database.rows[r]!;
        const page = folder ? pagesById.get(source.id)! : null;
        const was = matched[r];
        const cells: Record<string, JsonValue> = {};
        for (const { c, property, pick, now, percent } of columns) {
          // A column written before is read for its property as it is now; a cell that no longer reads that way stays.
          const value = now === null ? cellFor(database, r, c, pick) : cellAgain(database, r, c, pick, now, percent);
          if (value === undefined) {
            if (was === undefined) empty++;
            else unread++;
            const kept = was?.cells[property];
            if (kept !== undefined && kept !== null) cells[property] = kept;
          } else if (value !== null) cells[property] = value;
        }
        const title = cut(titles[r]!, MAX_TITLE);
        if (was === undefined) {
          const rowId = folder ? idFor(source.id) : rowIdFor(jobId, database.id, r);
          created.push(pageRow(rowId, id, title, keyUnder(id), "row"));
          values.push(op("row_values", rowId, { database_id: id, cells }, `row.${rowId}`));
          if (page !== null) {
            places.set(page.path, { id: rowId, title, kind: "page", row: true, wrote: true });
            const doc = bodyOf(page, rowId, false);
            const bodyHash = bodyHashOf(doc);
            batch.bodies.push({ pageId: rowId, doc, hash: bodyHash });
            batch.items.push({ path: page.path, kind: "page", pageId: rowId, sourceHash: page.sourceHash, outputHash: page.outputHash, bodyHash, title });
          }
          batch.rowRecords.push({ path: database.path, pageId: rowId, position: r, title, cells });
          counts.rows++;
          continue;
        }
        // A row written before: the cells the export changed since, each only if the workspace didn't change it too.
        const changed = columns.map((c) => c.property).filter((p) => !same(cells[p], was.cells[p]));
        if (changed.length > 0) {
          const patch = op("row_values", was.pageId, { cells: Object.fromEntries(changed.map((p) => [p, cells[p] ?? null])) }, `cells.${was.pageId}.${jobId}`, "PATCH", changed);
          values.push(patch);
          const names = Object.fromEntries(columns.filter((c) => changed.includes(c.property)).map((c) => [c.property, c.column.property.name]));
          batch.guards.push({ opId: patch.opId, kind: "cells", rowId: was.pageId, path: database.path, label: title || `row ${r + 1}`, written: Object.fromEntries(changed.map((p) => [p, was.cells[p] ?? null])), names });
          changes.rows++;
        }
        if (page !== null) {
          const pageItem = earlierOf(source.id, "page");
          const replaced = pageItem !== undefined && !unchanged(pageItem, page);
          places.set(page.path, { id: was.pageId, title, kind: "page", row: true, wrote: replaced });
          if (replaced) replace(page, pageItem, bodyOf(page, was.pageId, false));
        }
        if (changed.length === 0 && (page === null || earlierOf(source.id, "page") === undefined || unchanged(earlierOf(source.id, "page")!, page))) changes.unchanged++;
        // Cells of columns left out this time stay recorded as they were written.
        const kept = Object.fromEntries(leftOut.flatMap((c) => (was.cells[c.property] === undefined ? [] : [[c.property, was.cells[c.property]!]])));
        batch.rowRecords.push({ path: database.path, pageId: was.pageId, position: r, title, cells: { ...kept, ...cells } });
      }
      // Rows' pages first: the upload writes pages out before its first database operation, once.
      batch.ops.push(...created, ...values);
      batch.rows = created.length;
      flush();
    }
    if (unread > 0) left.push({ path: database.path, what: "database", why: `${unread} cells no longer read as their columns did; they're left as they were` });
    if (empty > 0) left.push({ path: database.path, what: "database", why: `${empty} cells of new rows don't read as their columns do; they're empty` });
    const kept = new Set(matched.filter((m) => m !== undefined).map((m) => m!.pageId));
    for (const row of earlierRows) if (!kept.has(row.pageId)) left.push({ path: database.path, what: "database", why: `the row ${row.title || `at ${row.position + 1}`} is no longer in the export; it's kept` });
  }
  flush();
  for (const [path, item] of Object.entries(earlier.items)) {
    if (item.trashed || bundle.pages.some((p) => p.path === path) || bundle.databases.some((d) => d.path === path)) continue;
    left.push({ path, what: item.kind, why: "it's no longer in the export; it's kept" });
  }
  return { batches, left, counts, changes, top, places };
}

/** Whether a page uses an attachment: one not stored this time is then a skipped page's, stored before. */
function usedByAPage(bundle: ImportBundle, attachmentId: string): boolean {
  const uses = (node: ProseMirrorJson): boolean => (node.attrs?.["attachmentId"] === attachmentId) || (node.content ?? []).some(uses);
  return bundle.pages.some((p) => uses(p.doc));
}

/** The index of the column named `name`, or null. */
function findColumn(database: ImportDatabase, name: string | null): number | null {
  if (name === null) return null;
  const index = database.columns.findIndex((c) => c.property.name === name);
  return index === -1 ? null : index;
}
