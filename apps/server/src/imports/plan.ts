import { readCell, readingType, type ImportBundle, type ImportColumn, type ImportDatabase, type ImportPage, type JsonValue, type ProseMirrorJson, type ReadingKey } from "@workspace/import";
import type { Property, View } from "@workspace/schema";
import { MAX_TEXT } from "@workspace/schema/cells";
import { keyAfter } from "@workspace/schema/order";
import { createHash } from "node:crypto";
import { MAX_TITLE } from "../upload/changes.ts";
import { MAX_ROWS } from "../upload/databases.ts";
import { hashOp, type Op, type Table } from "../upload/parse.ts";

/**
 * What an import job writes, worked out from the importer's bundle and the member's choices before anything is
 * written (docs/design/m4-import.md, "What gets written"; decision 0061). Everything here is pure and deterministic:
 * the same bundle, choices and job id give the same batches, ids and operations every time, so a job that stops and
 * resumes writes exactly what it would have, and an operation the ledger already holds is recognized as a retry.
 *
 * Every id is the importer's id hashed with the job's, so two imports of the same export get different ids, and
 * links between imported pages are written with their final ids from the start: no second pass rewrites them.
 */

/** Operations per batch, each batch one transaction. A page brings its body; a row is two operations. */
export const BATCH_OPS = 500;
export const BATCH_PAGES = 200;

/** A table's column, as the member confirmed it: its inferred type, or text. Other readings come with M4 PR 3. */
/** A column as the readers typed it, or read again one of the ways the member may choose (decision 0062). */
export type ColumnChoice = "inferred" | ReadingKey;
export type DatabaseChoice = { title: number | null; columns: ColumnChoice[] };
/** Where the import's top-level pages go, and the sort key of the last page already there (null if none). */
export type Destination = { workspaceId: string; parentId: string | null; scope: "workspace" | "private"; afterKey: string | null };
/** What the start route fixes once, so a resumed job plans exactly what it started with. */
export type Choices = { databases: Record<string, DatabaseChoice>; destination: Destination };

export type BodyWrite = { pageId: string; doc: ProseMirrorJson; hash: string };
export type AttachmentWrite = { id: string; path: string; pageId: string; name: string };
export type ItemWrite = { path: string; kind: "page" | "database"; pageId: string; sourceHash: string | null; outputHash: string; bodyHash: string | null };
export type Batch = { ops: Op[]; bodies: BodyWrite[]; attachments: AttachmentWrite[]; items: ItemWrite[]; rows: number };
/** Something the bundle had that this job won't write, and why, for the result report. */
export type Left = { path: string; what: "page" | "database" | "attachment"; why: string };
/** A page or database the job puts straight under its destination, for the result's links. */
export type Made = { id: string; title: string; kind: "page" | "database" };
export type Plan = { batches: Batch[]; left: Left[]; counts: { pages: number; databases: number; rows: number; attachments: number }; top: Made[] };

const hashed = (jobId: string, id: string, length: number): string => createHash("sha256").update(`${jobId}\u0000${id}`).digest("base64url").slice(0, length);
/** Ids in the workspace for the importer's ids: pages and rows like the app's own, properties as the schema requires. */
export const pageIdFor = (jobId: string, id: string): string => `p${hashed(jobId, id, 22)}`;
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

const op = (table: Table, id: string, data: Record<string, unknown>, opId: string): Op => {
  const base = { op: "PUT" as const, table, id, data };
  // createdAt is set when the batch is sent: it isn't part of the hash, so a resent batch is the same operations.
  return { ...base, opId, createdAt: 0, hash: hashOp(base) };
};

/** The property a column becomes, with the job's id. */
function propertyFor(jobId: string, column: ImportColumn, choice: ColumnChoice): Property {
  const id = propertyIdFor(jobId, column.property.id);
  if (choice === "inferred") return { ...column.property, id } as Property;
  const base = { id, name: column.property.name, version: 0, deletedAt: null };
  const type = readingType(choice);
  return type === "number" ? { ...base, type, format: "plain" } : { ...base, type };
}

/**
 * A row's cell for a column, as written: the importer's value, or the cell's own text read the chosen way. The
 * preview offers only readings that fit every cell, so one that doesn't means the bundle isn't the one the member saw.
 */
function cellFor(database: ImportDatabase, row: number, column: number, choice: ColumnChoice): JsonValue | null {
  const r = database.rows[row]!;
  if (choice === "inferred") return r.values[column] ?? null;
  const read = readCell(choice, r.raw[column] ?? "");
  if (!read.ok) throw new Error(`${database.path}: row ${row + 1} doesn't fit the reading chosen for column ${column + 1}`);
  return typeof read.value === "string" ? cut(read.value, MAX_TEXT) : read.value;
}

/** The plan for a job. `choices.databases` names every database to write; one it leaves out isn't written. */
export function planImport(jobId: string, bundle: ImportBundle, choices: Choices): Plan {
  const left: Left[] = [];
  const databases = bundle.databases.filter((d) => {
    const why = databaseRefusal(d) ?? (choices.databases[d.id] === undefined ? "it wasn't chosen" : null);
    if (why !== null) left.push({ path: d.path, what: "database", why });
    return why === null;
  });
  const written = new Set([...bundle.pages.map((p) => p.id), ...databases.map((d) => d.id)]);
  const attachmentsById = new Map(bundle.attachments.map((a) => [a.id, a]));
  const ids: IdMap = {
    page: (id) => (written.has(id) ? pageIdFor(jobId, id) : undefined),
    attachment: (id) => (attachmentsById.has(id) ? attachmentIdFor(jobId, id) : undefined),
  };
  const { workspaceId, parentId: destination, scope, afterKey } = choices.destination;
  // Sort keys, by the importer's parent (null: the destination): the import's top-level items after what the
  // destination already holds, everything else from the start.
  const lastKey = new Map<string | null, string | null>([[null, afterKey]]);
  const keyFor = (importerParent: string | null) => {
    const key = keyAfter(lastKey.get(importerParent) ?? null);
    lastKey.set(importerParent, key);
    return key;
  };
  const parentFor = (importerParent: string | null) => (importerParent === null ? destination : pageIdFor(jobId, importerParent));

  const batches: Batch[] = [];
  let batch: Batch = { ops: [], bodies: [], attachments: [], items: [], rows: 0 };
  const flush = () => {
    if (batch.ops.length > 0) batches.push(batch);
    batch = { ops: [], bodies: [], attachments: [], items: [], rows: 0 };
  };
  const counts = { pages: 0, databases: 0, rows: 0, attachments: 0 };
  const top: Made[] = [];
  const stored = new Set<string>();
  const pageRow = (id: string, parentId: string | null, title: string, sortKey: string, kind: "page" | "database" | "row") =>
    op("page", id, { workspace_id: workspaceId, parent_id: parentId, scope, title: cut(title, MAX_TITLE), sort_key: sortKey, kind }, `page.${id}`);

  // Pages, parents first (the importer's order), a batch at a time.
  for (const page of bundle.pages) {
    if (batch.bodies.length >= BATCH_PAGES) flush();
    const id = pageIdFor(jobId, page.id);
    const used = new Set<string>();
    const remapped = remapDoc(page.doc, ids, used);
    const table = frontMatterTable(page);
    const doc: ProseMirrorJson = table === null ? remapped : { ...remapped, content: [table, ...(remapped.content ?? [])] };
    const bodyHash = sha256(canonicalJson(doc));
    batch.ops.push(pageRow(id, parentFor(page.parentId), page.title, keyFor(page.parentId), "page"));
    if (page.parentId === null) top.push({ id, title: cut(page.title, MAX_TITLE), kind: "page" });
    batch.bodies.push({ pageId: id, doc, hash: bodyHash });
    batch.items.push({ path: page.path, kind: "page", pageId: id, sourceHash: page.sourceHash, outputHash: page.outputHash, bodyHash });
    counts.pages++;
    // Each attachment is stored with the first page that uses it; that page lends it access (decision 0060).
    for (const importerId of used) {
      if (stored.has(importerId)) continue;
      stored.add(importerId);
      const a = attachmentsById.get(importerId)!;
      batch.attachments.push({ id: attachmentIdFor(jobId, importerId), path: a.path, pageId: id, name: a.path.split("/").pop()! });
      counts.attachments++;
    }
  }
  for (const a of bundle.attachments) if (!stored.has(a.id)) left.push({ path: a.path, what: "attachment", why: "no imported page uses it" });

  // Databases: the database page, its properties and a table view in one batch, then its rows.
  for (const database of databases) {
    flush();
    const choice = choices.databases[database.id]!;
    const id = pageIdFor(jobId, database.id);
    batch.ops.push(pageRow(id, parentFor(database.parentId), database.name, keyFor(database.parentId), "database"));
    if (database.parentId === null) top.push({ id, title: cut(database.name, MAX_TITLE), kind: "database" });
    const columns = database.columns.map((column, c) => ({ c, column, choice: choice.columns[c] ?? "inferred" })).filter(({ c }) => c !== choice.title);
    let position: string | null = null;
    const properties = columns.map(({ column, choice: pick }) => propertyFor(jobId, column, pick));
    for (const property of properties) {
      position = keyAfter(position);
      batch.ops.push(op("database_property", property.id, { database_id: id, position, property }, `prop.${property.id}`));
    }
    const view: View = { id: viewIdFor(jobId, database.id), databaseId: id, name: "Table", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] };
    batch.ops.push(op("database_view", view.id, { database_id: id, position: keyAfter(null), view }, `view.${view.id}`));
    batch.items.push({ path: database.path, kind: "database", pageId: id, sourceHash: database.sourceHash, outputHash: database.outputHash, bodyHash: null });
    counts.databases++;
    flush();
    let rowKey: string | null = null;
    const perBatch = Math.floor(BATCH_OPS / 2);
    for (let start = 0; start < database.rows.length; start += perBatch) {
      const pages: Op[] = [];
      const values: Op[] = [];
      for (let r = start; r < Math.min(start + perBatch, database.rows.length); r++) {
        const rowId = pageIdFor(jobId, database.rows[r]!.id);
        rowKey = keyAfter(rowKey);
        const title = choice.title === null ? "" : String(cellFor(database, r, choice.title, "text") ?? "");
        pages.push(pageRow(rowId, id, title, rowKey, "row"));
        const cells: Record<string, JsonValue> = {};
        columns.forEach(({ c, choice: pick }, i) => {
          const value = cellFor(database, r, c, pick);
          if (value !== null) cells[properties[i]!.id] = value;
        });
        values.push(op("row_values", rowId, { database_id: id, cells }, `row.${rowId}`));
      }
      // Rows' pages first: the upload writes pages out before its first database operation, once.
      batch.ops.push(...pages, ...values);
      batch.rows = pages.length;
      counts.rows += pages.length;
      flush();
    }
  }
  flush();
  return { batches, left, counts, top };
}
