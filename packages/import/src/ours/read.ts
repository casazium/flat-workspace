import { isIcon, ICON_MAX } from "@workspace/export";
import {
  EXACT_DIR,
  FILES_DIR,
  FORMAT,
  FORMAT_VERSION,
  MANIFEST,
  SHARD_BYTES,
  type CommentsRecord,
  type ExportAttachment,
  type ExportComment,
  type ExportDatabase,
  type ExportEdge,
  type ExportFormula,
  type ExportPage,
  type ExportPerson,
  type ExportProperty,
  type ExportRow,
  type ExportThread,
  type ExportView,
  type FileRecord,
  type HashRecord,
  type Manifest,
  type PageRecord,
  type PageKind,
} from "@workspace/export/workspace";
import { checkDepth, MAX_COMMENT_CHARS, parseComment, parseDoc } from "@workspace/editor";
import { validateStored } from "@workspace/formula";
import { MAX_FORMULA_SOURCE_UNITS, Property, View } from "@workspace/schema";
import { mapWidths } from "@workspace/schema/view-parts";
import { formulaReferences, titlePropertyId } from "@workspace/schema/title";
import { cellProblem } from "@workspace/schema/cells";
import { parse as parseYaml } from "yaml";
import { readEdited } from "./edited.ts";

/**
 * Reads a whole-workspace export back (docs/design/workspace-export.md, "Importing it back"). `_exact` is what it
 * reads; the Markdown, CSV and schema files only tell it what someone edited. Nothing in the archive is trusted: its
 * hashes can be recomputed by whoever edited it, so every page, document, property, formula, row, edge, comment and
 * file is checked here as the server checks what a device sends, and anything that doesn't hold is left out and
 * reported, never written as it came.
 *
 * What comes back keeps the archive's ids. The import job maps them to new ones (`remapWorkspace`), so an archive can
 * never name anything already in the destination.
 */

/** Limits of this format (question 6): counted in pages, rows and bytes rather than files. */
export const OURS_LIMITS = {
  /** Pages and databases; rows are counted on their own. */
  pages: 20_000,
  rows: 200_000,
  /** A page body as JSON: the page cap (decision 0114). The page service checks its encoded size again when writing. */
  docBytes: 32 * 1024 * 1024,
  /** One `_exact` file: a little more than the writer's shards, which hold whole lines. */
  shardBytes: SHARD_BYTES + 1024 * 1024,
  /** workspace.yaml, a schema file, a CSV or one page's Markdown. */
  textBytes: 64 * 1024 * 1024,
  /** Every edited page's Markdown together: what is parsed again, so it is bounded on its own. */
  editedBytes: 256 * 1024 * 1024,
  /** The archive as a whole. Attachments count against the destination's storage when the import writes them. */
  totalBytes: 20 * 1024 * 1024 * 1024,
  /** One attachment: the most an upload takes (the server's MAX_ATTACHMENT_BYTES). */
  fileBytes: 25 * 1024 * 1024,
  files: 100_000,
  /** A ZIP's entries: every page's and row's Markdown, the databases' files, and the attachments. */
  entries: 340_000,
  /** Per database, as the server allows (MAX_PROPS, MAX_VIEWS, MAX_ROWS). */
  propertiesPerDatabase: 200,
  viewsPerDatabase: 50,
  rowsPerDatabase: 50_000,
  edges: 1_000_000,
  threadsPerPage: 10_000,
  commentsPerThread: 10_000,
  /** Notes kept for the report; past this they're counted, not kept. */
  notes: 1_000,
} as const;

const MAX_TITLE = 2_000;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
const ID = /^\S{1,200}$/;
const ATTACHMENT_ID = /^a_[A-Za-z0-9_-]{16,64}$/;
const KINDS: readonly PageKind[] = ["page", "database", "row"];

/** The archive, however it arrived: its paths, already normalized, and a way to read each. */
export type ExportArchive = {
  readonly paths: readonly string[];
  readonly size: (path: string) => number;
  readonly read: (path: string) => Promise<Uint8Array>;
};

export type ReadNote = { readonly code: string; readonly detail: string; readonly path?: string; readonly id?: string };

export type ReadWorkspace = {
  readonly manifest: Manifest;
  readonly pages: readonly ExportPage[];
  /** Each page's body in our schema, or null. */
  readonly bodies: ReadonlyMap<string, unknown>;
  readonly databases: readonly ExportDatabase[];
  readonly threads: ReadonlyMap<string, readonly ExportThread[]>;
  readonly files: readonly { readonly attachment: ExportAttachment; readonly path: string }[];
  /** What was left out, changed or noticed, for the import report. */
  readonly notes: readonly ReadNote[];
};

/** An archive this reader won't read at all: not this format, a version it doesn't know, or past a limit. */
export class ExportFormatError extends Error {
  override readonly name = "ExportFormatError";
}

/** The folder the archive's files are under, when it has workspace.yaml at its top or under one folder; else null. */
export function exportRoot(paths: readonly string[]): string | null {
  if (paths.includes(MANIFEST)) return "";
  const tops = new Set(paths.map((p) => p.split("/")[0]));
  if (tops.size !== 1) return null;
  const [top] = [...tops];
  return paths.includes(`${top}/${MANIFEST}`) ? `${top}/` : null;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTime = (v: unknown): v is string => typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v));
const isId = (v: unknown): v is string => typeof v === "string" && ID.test(v);
const isText = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max && v.isWellFormed();

/** An attachment's media type from its first bytes, as uploads are (apps/server's attachments/kind.ts): only four image kinds are shown inline. */
function sniff(head: Uint8Array): string {
  const at = (bytes: readonly number[], from = 0) => head.length >= from + bytes.length && bytes.every((b, i) => head[from + i] === b);
  const ascii = (t: string) => [...t].map((c) => c.charCodeAt(0));
  if (at([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return IMAGE_TYPES[0];
  if (at([0xff, 0xd8, 0xff])) return IMAGE_TYPES[1];
  if (at(ascii("GIF87a")) || at(ascii("GIF89a"))) return IMAGE_TYPES[2];
  if (at(ascii("RIFF")) && at(ascii("WEBP"), 8)) return IMAGE_TYPES[3];
  return "application/octet-stream";
}

/** An attachment's name as uploads keep it: its last part, no control or format characters, trimmed, "file" if nothing's left. */
export function attachmentName(raw: string): string {
  const last = raw.split(/[/\\]/).at(-1) ?? "";
  const clean = last.normalize("NFC").replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
  const cut = [...clean].slice(0, 255).join("");
  return cut === "" || cut === "." || cut === ".." ? "file" : cut;
}

function page(v: unknown): ExportPage | null {
  if (!isObject(v)) return null;
  const { id, parentId, kind, title, icon, sortKey, private: priv, createdAt, updatedAt } = v;
  if (!isId(id) || !(parentId === null || isId(parentId)) || !KINDS.includes(kind as PageKind)) return null;
  if (!isText(title, MAX_TITLE) || !(icon === null || (typeof icon === "string" && icon.length <= ICON_MAX && isIcon(icon)))) return null;
  if (typeof sortKey !== "string" || !/^[0-9A-Za-z]{1,200}$/.test(sortKey) || typeof priv !== "boolean" || !isTime(createdAt) || !isTime(updatedAt)) return null;
  return { id, parentId, kind: kind as PageKind, title, icon, sortKey, private: priv, createdAt, updatedAt };
}

function person(v: unknown): ExportPerson | null {
  return isObject(v) && isId(v["id"]) && isText(v["name"], 200) ? { id: v["id"], name: v["name"] } : null;
}

/** The manifest, or ExportFormatError. */
export function readManifest(text: string): Manifest {
  let value: unknown;
  try {
    value = parseYaml(text, { maxAliasCount: 0, prettyErrors: false });
  } catch {
    throw new ExportFormatError(`${MANIFEST} isn't valid YAML`);
  }
  if (!isObject(value) || value["format"] !== FORMAT) throw new ExportFormatError(`${MANIFEST} doesn't describe a workspace export`);
  const version = value["version"];
  if (!Number.isInteger(version) || (version as number) < 1) throw new ExportFormatError("the export has no version");
  if ((version as number) > FORMAT_VERSION) throw new ExportFormatError(`the export is version ${version}, newer than this app reads (${FORMAT_VERSION})`);
  const workspace = value["workspace"];
  const by = person(value["exportedBy"]);
  if (!isObject(workspace) || !isId(workspace["id"]) || !isText(workspace["name"], 200) || !isTime(value["exportedAt"]) || by === null) throw new ExportFormatError(`${MANIFEST} is missing what it must say`);
  const people = Array.isArray(value["people"]) ? value["people"].map(person).filter((p): p is ExportPerson => p !== null) : [];
  // The app computes in UTC; an archive can't say otherwise.
  const clock = { now: isObject(value["clock"]) && isTime(value["clock"]["now"]) ? value["clock"]["now"] : (value["exportedAt"] as string), zone: "UTC" };
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => isText(s, 1000)) : []);
  const counts = isObject(value["counts"]) ? value["counts"] : {};
  const count = (k: string) => (Number.isSafeInteger(counts[k]) ? (counts[k] as number) : 0);
  return {
    format: FORMAT,
    version: version as number,
    workspace: { id: workspace["id"], name: workspace["name"] },
    exportedAt: value["exportedAt"] as string,
    exportedBy: by,
    clock,
    people,
    counts: { pages: count("pages"), databases: count("databases"), rows: count("rows"), files: count("files"), comments: count("comments") },
    leftOut: strings(value["leftOut"]),
    filesLeftOut: strings(value["filesLeftOut"]),
  };
}

export type OursLimits = { readonly [K in keyof typeof OURS_LIMITS]: number };

export async function readWorkspaceExport(archive: ExportArchive, limits: OursLimits = OURS_LIMITS): Promise<ReadWorkspace> {
  const root = exportRoot(archive.paths);
  if (root === null) throw new ExportFormatError(`no ${MANIFEST} at the archive's top`);
  const total = archive.paths.reduce((n, p) => n + archive.size(p), 0);
  if (total > limits.totalBytes) throw new ExportFormatError("the export is larger than an import takes");
  const inside = new Set(archive.paths.filter((p) => p.startsWith(root)).map((p) => p.slice(root.length)));
  let bytesRead = 0;
  /** Reads a file, counting what is read: an archive can name one file many times, but can't make it read more than it holds. */
  const readCounted = async (path: string): Promise<Uint8Array> => {
    const bytes = await archive.read(root + path);
    bytesRead += bytes.length;
    if (bytesRead > limits.totalBytes) throw new ExportFormatError("the export asks for more reading than an import takes");
    return bytes;
  };
  const readText = async (path: string, max: number): Promise<string | null> => {
    if (!inside.has(path) || archive.size(root + path) > max) return null;
    try {
      return decoder.decode(await readCounted(path));
    } catch {
      return null;
    }
  };
  const manifestText = await readText(MANIFEST, 1024 * 1024);
  if (manifestText === null) throw new ExportFormatError(`${MANIFEST} can't be read`);
  const manifest = readManifest(manifestText);
  const notes: ReadNote[] = [];
  let unnoted = 0;
  const note = (code: string, detail: string, where: { path?: string; id?: string } = {}) => {
    if (notes.length < limits.notes) notes.push({ code, detail, ...where });
    else unnoted += 1;
  };

  /** Every record of one kind of shard, in order. A line that isn't JSON is noted and skipped. */
  async function* records(kind: string): AsyncGenerator<{ value: unknown; path: string }> {
    const shards = [...inside].filter((p) => p.startsWith(`${EXACT_DIR}/${kind}-`) && p.endsWith(".jsonl")).sort();
    for (const path of shards) {
      if (archive.size(root + path) > limits.shardBytes) {
        note("shard-too-large", "an _exact file is larger than an export writes, and was skipped", { path });
        continue;
      }
      const text = await readText(path, limits.shardBytes);
      if (text === null) {
        note("shard-unreadable", "an _exact file isn't UTF-8 text, and was skipped", { path });
        continue;
      }
      for (const line of text.split("\n")) {
        if (line === "") continue;
        try {
          const value: unknown = JSON.parse(line);
          checkDepth(isObject(value) ? value : {});
          yield { value, path };
        } catch {
          note("line-invalid", "a line of an _exact file isn't valid, and was skipped", { path });
        }
      }
    }
  }

  // Pages first: every other record must name pages that are here.
  const pages = new Map<string, ExportPage>();
  const bodies = new Map<string, unknown>();
  const paths = new Map<string, string>();
  const pathOwners = new Set<string>();
  let rowsSeen = 0;
  for await (const { value, path } of records("pages")) {
    const record = value as Partial<PageRecord>;
    const p = page(record.page);
    if (p === null) {
      note("page-invalid", "a page record doesn't hold a valid page", { path });
      continue;
    }
    if (pages.has(p.id)) {
      note("page-duplicate", "a page appears twice; the first is kept", { id: p.id });
      continue;
    }
    if (p.kind === "row") rowsSeen += 1;
    if (rowsSeen > limits.rows) throw new ExportFormatError(`the export has more than ${limits.rows} rows`);
    if (pages.size - rowsSeen >= limits.pages) throw new ExportFormatError(`the export has more than ${limits.pages} pages`);
    let doc: unknown = null;
    if (record.doc !== null && record.doc !== undefined) {
      if (JSON.stringify(record.doc).length > limits.docBytes) note("body-too-large", "a page's text is larger than a page takes; it comes back empty", { id: p.id });
      else {
        try {
          doc = parseDoc(record.doc).toJSON();
        } catch (e) {
          note("body-invalid", `a page's text isn't a valid document (${e instanceof Error ? e.message : "invalid"}); it comes back empty`, { id: p.id });
        }
      }
    }
    pages.set(p.id, p);
    bodies.set(p.id, doc);
    // A page's Markdown: its own file, once, never one of the export's own.
    const md = record.path;
    if (typeof md === "string" && md.length <= 1024 && md.endsWith(".md") && !md.startsWith(`${EXACT_DIR}/`) && !md.startsWith(`${FILES_DIR}/`) && !pathOwners.has(md)) {
      pathOwners.add(md);
      paths.set(p.id, md);
    } else if (md !== undefined && md !== null) note("page-path-invalid", "a page's Markdown path isn't one an export writes; its text comes from _exact", { id: p.id });
  }
  // A parent that isn't here makes a page top level; a row must sit in a database that is.
  for (const [id, p] of pages) {
    const parent = p.parentId === null ? null : pages.get(p.parentId);
    if (p.kind === "row" && parent?.kind !== "database") {
      pages.delete(id);
      bodies.delete(id);
      note("row-orphan", "a row whose database isn't in the export was left out", { id });
    } else if (p.parentId !== null && parent === undefined) {
      pages.set(id, { ...p, parentId: null });
      note("parent-missing", "a page whose parent isn't in the export comes back at the top", { id });
    }
  }
  // A loop of parents reaches no top: break it at a page that isn't a row, which comes back at the top.
  const settled = new Set<string>();
  for (const start of pages.keys()) {
    const trail: string[] = [];
    const onTrail = new Set<string>();
    let at: string | null = start;
    while (at !== null && !settled.has(at) && !onTrail.has(at)) {
      trail.push(at);
      onTrail.add(at);
      at = pages.get(at)?.parentId ?? null;
    }
    if (at !== null && onTrail.has(at)) {
      const loop = trail.slice(trail.indexOf(at));
      const cut = loop.find((id) => pages.get(id)!.kind !== "row") ?? loop[0]!;
      const p = pages.get(cut)!;
      if (p.kind === "row") {
        pages.delete(cut);
        bodies.delete(cut);
        note("row-orphan", "a row in a loop of parents was left out", { id: cut });
      } else {
        pages.set(cut, { ...p, parentId: null });
        note("parent-loop", "a page in a loop of parents comes back at the top", { id: cut });
      }
    }
    for (const id of trail) settled.add(id);
  }
  // A row whose loop was broken above may have lost its database.
  for (const [id, p] of pages) {
    if (p.kind === "row" && pages.get(p.parentId ?? "")?.kind !== "database") {
      pages.delete(id);
      bodies.delete(id);
      note("row-orphan", "a row whose database isn't in the export was left out", { id });
    }
  }

  // Files: the bytes are hashed here; what the archive claims about them means nothing.
  const files: { attachment: ExportAttachment; path: string }[] = [];
  const seenFiles = new Set<string>();
  // Attachments with the same bytes and name share one file; each file is read and hashed once.
  const fileFacts = new Map<string, { size: number; sha256: string; mediaType: string }>();
  for await (const { value } of records("files")) {
    const record = value as Partial<FileRecord>;
    const a = record.attachment as Partial<ExportAttachment> | undefined;
    const path = record.path;
    if (!isObject(a) || typeof a.id !== "string" || !ATTACHMENT_ID.test(a.id) || !isId(a.pageId) || !pages.has(a.pageId) || !isText(a.name, 1_000) || a.name.trim() === "") {
      note("file-invalid", "a file record isn't valid, and was left out");
      continue;
    }
    if (typeof path !== "string" || !path.startsWith(`${FILES_DIR}/`) || !inside.has(path) || seenFiles.has(a.id)) {
      note("file-missing", "a file isn't in the export, and was left out", { id: a.id });
      continue;
    }
    if (files.length >= limits.files) {
      note("file-too-many", "the export has more files than an import takes; the rest were left out", { id: a.id });
      continue;
    }
    if (archive.size(root + path) > limits.fileBytes) {
      note("file-too-large", "a file is larger than an upload takes, and was left out", { id: a.id, path });
      continue;
    }
    seenFiles.add(a.id);
    let facts = fileFacts.get(path);
    if (facts === undefined) {
      const bytes = await readCounted(path);
      facts = { size: bytes.length, sha256: await sha256(bytes), mediaType: sniff(bytes.subarray(0, 16)) };
      fileFacts.set(path, facts);
    }
    if (facts.sha256 !== a.sha256) note("file-changed", "a file's bytes aren't what the export recorded; the bytes found are used", { id: a.id, path });
    files.push({ attachment: { id: a.id, pageId: a.pageId, name: attachmentName(a.name), mediaType: facts.mediaType, size: facts.size, sha256: facts.sha256 }, path });
  }

  // What people could have edited, and whether they did.
  const hashes = new Map<string, HashRecord>();
  for await (const { value } of records("hashes")) {
    const h = value as Partial<HashRecord>;
    if (typeof h.path === "string" && typeof h.sha256 === "string" && isObject(h.of) && isId(h.of["id"])) hashes.set(h.path, h as HashRecord);
  }
  const edited = async (path: string): Promise<"same" | "edited" | "missing"> => {
    const recorded = hashes.get(path);
    if (!inside.has(path)) return "missing";
    if (recorded === undefined) return "edited";
    // Larger than an export writes such a file: not read to hash it, and taken as edited (and then too large to read).
    if (archive.size(root + path) > limits.textBytes) return "edited";
    return (await sha256(await readCounted(path))) === recorded.sha256 ? "same" : "edited";
  };
  const people = new Set(manifest.people.map((p) => p.id));
  const fileIds = new Set(files.map((f) => f.attachment.id));
  // A database is linked to by its CSV.
  const linkPaths = new Map(paths);
  for (const [path, h] of hashes) if (h.of.kind === "csv" && pages.get(h.of.id)?.kind === "database" && !linkPaths.has(h.of.id)) linkPaths.set(h.of.id, path);
  let editedRead = 0;
  const editedContext = { paths: linkPaths, pages, fileIds, files, people };
  for (const [id, path] of paths) {
    const state = await edited(path);
    if (state === "same") continue;
    if (state === "missing") {
      note("page-file-missing", "a page's Markdown file is gone; its text comes from _exact", { id, path });
      continue;
    }
    if (editedRead + archive.size(root + path) > limits.editedBytes) {
      note("page-edited-too-much", "more Markdown was edited than an import reads again; this page's text comes from _exact", { id, path });
      continue;
    }
    editedRead += archive.size(root + path);
    const text = await readText(path, limits.textBytes);
    if (text === null) {
      note("page-file-unreadable", "a page's Markdown file isn't UTF-8 text; its text comes from _exact", { id, path });
      continue;
    }
    const read = readEdited(text, path, bodies.get(id) ?? null, editedContext);
    if (read.doc !== null && JSON.stringify(read.doc).length > limits.docBytes) {
      note("page-edited-too-large", "a page's edited Markdown makes more text than a page takes; its text comes from _exact", { id, path });
      continue;
    }
    if (read.doc === null) {
      note("page-edited-unreadable", `a page's Markdown was edited but can't be read (${read.problem}); its text comes from _exact`, { id, path });
      continue;
    }
    bodies.set(id, read.doc);
    note("page-edited", `a page's Markdown was edited, so its text was read from it${read.lost.length > 0 ? `, losing ${read.lost.join("; ")}` : ""}; its title, icon and place come from _exact`, { id, path });
  }
  for (const [path, h] of hashes) {
    if (h.of.kind === "page") continue;
    if ((await edited(path)) === "edited") note("table-edited", `an edited ${h.of.kind === "csv" ? "CSV" : "schema"} file isn't read; the database comes from _exact as it was exported`, { id: h.of.id, path });
  }

  // Databases.
  const databases: ExportDatabase[] = [];
  const seenDatabases = new Set<string>();
  const raw: Record<string, unknown>[] = [];
  for await (const { value } of records("databases")) {
    if (!isObject(value) || !isId(value["id"]) || pages.get(value["id"])?.kind !== "database" || seenDatabases.has(value["id"])) {
      note("database-invalid", "a database record isn't valid, or isn't of a database in the export, and was left out");
      continue;
    }
    seenDatabases.add(value["id"]);
    raw.push(value);
  }
  // Properties of every database first, for relations and rollups that reach another.
  const propertiesOf = new Map<string, ExportProperty[]>();
  const titleIds = new Set([...pages.values()].filter((p) => p.kind === "database").map((p) => titlePropertyId(p.id)));
  for (const value of raw) {
    const id = value["id"] as string;
    const list: ExportProperty[] = [];
    const ids = new Set<string>();
    for (const item of Array.isArray(value["properties"]) ? value["properties"] : []) {
      if (list.length >= limits.propertiesPerDatabase) {
        note("property-too-many", "a database has more properties than the app allows; the rest were left out", { id });
        break;
      }
      const parsed = isObject(item) && typeof item["position"] === "string" && item["position"].length <= 200 ? Property.safeParse(item["property"]) : null;
      // A title property's id is derived from its database's, so no property may take one.
      if (!parsed?.success || ids.has(parsed.data.id) || titleIds.has(parsed.data.id)) {
        note("property-invalid", "a property isn't valid, and was left out", { id });
        continue;
      }
      ids.add(parsed.data.id);
      list.push({ position: item["position"] as string, property: parsed.data });
    }
    propertiesOf.set(id, list);
  }
  const allProperties = new Map<string, { database: string; property: Property }>();
  for (const [database, list] of propertiesOf) for (const { property } of list) if (!allProperties.has(property.id)) allProperties.set(property.id, { database, property });
  const ownerOf = (propertyId: string) => allProperties.get(propertyId)?.database;
  const rowsOf = new Map<string, string[]>();
  for (const p of pages.values()) {
    if (p.kind !== "row") continue;
    const list = rowsOf.get(p.parentId!) ?? [];
    list.push(p.id);
    rowsOf.set(p.parentId!, list);
  }
  let edgeCount = 0;
  for (const value of raw) {
    const id = value["id"] as string;
    const own = new Map((propertiesOf.get(id) ?? []).map((p) => [p.property.id, p.property]));
    const properties = (propertiesOf.get(id) ?? []).flatMap((entry): ExportProperty[] => {
      const { property } = entry;
      // A property id belongs to one database; a relation's target and a rollup's relation must be here.
      if (ownerOf(property.id) !== id) return note("property-duplicate", "a property id is used by two databases; the first keeps it", { id }), [];
      if (property.type === "relation") {
        if (pages.get(property.targetDatabaseId)?.kind !== "database") return note("relation-target-missing", "a relation's database isn't in the export; it was left out", { id }), [];
        // A backlink is the target database's relation pointing back here, and naming this one; anything else is dropped.
        const back = property.backlinkPropertyId === undefined ? undefined : allProperties.get(property.backlinkPropertyId);
        const pointsBack = back !== undefined && back.database === property.targetDatabaseId && back.property.type === "relation" && back.property.targetDatabaseId === id && back.property.backlinkPropertyId === property.id;
        if (property.backlinkPropertyId !== undefined && !pointsBack) {
          note("backlink-invalid", "a relation's backlink isn't a relation pointing back; the relation is kept without it", { id });
          const { backlinkPropertyId: _, ...rest } = property;
          return [{ ...entry, property: rest }];
        }
      }
      if (property.type === "rollup") {
        const relation = own.get(property.relationPropertyId);
        const target = relation?.type === "relation" ? relation.targetDatabaseId : null;
        const reaches = target !== null && (property.targetPropertyId === titlePropertyId(target) || ownerOf(property.targetPropertyId) === target);
        if (!reaches) return note("rollup-invalid", "a rollup's relation or property isn't in the databases it names; it was left out", { id }), [];
      }
      return [entry];
    });
    const kept = new Map(properties.map((p) => [p.property.id, p.property]));

    const formulas: ExportFormula[] = [];
    const formulaOf = new Set<string>();
    const refs = formulaReferences(id, properties.map((p) => p.property));
    for (const item of Array.isArray(value["formulas"]) ? value["formulas"] : []) {
      if (!isObject(item) || kept.get(item["propertyId"] as string)?.type !== "formula" || formulaOf.has(item["propertyId"] as string)) {
        note("formula-invalid", "a formula isn't of a formula property of its database, or appears twice; it was left out", { id });
        continue;
      }
      const languageVersion = item["languageVersion"];
      const source = item["source"];
      if (!Number.isInteger(languageVersion) || !isText(source, MAX_FORMULA_SOURCE_UNITS) || typeof item["disabled"] !== "boolean") {
        note("formula-invalid", "a formula isn't valid; it comes back empty", { id: item["propertyId"] as string });
        continue;
      }
      if (!validateStored({ languageVersion: languageVersion as number, source }, refs, "").ok) {
        note("formula-invalid", "a formula isn't a valid formula of its database; it comes back empty", { id: item["propertyId"] as string });
        continue;
      }
      formulaOf.add(item["propertyId"] as string);
      formulas.push({ propertyId: item["propertyId"] as string, languageVersion: languageVersion as number, source, disabled: item["disabled"] });
    }

    const views: ExportView[] = [];
    const viewIds = new Set<string>();
    // A view names only this database's properties, or its title.
    const mine = (ref: string) => ref === "title" || kept.has(ref);
    for (const item of Array.isArray(value["views"]) ? value["views"] : []) {
      if (views.length >= limits.viewsPerDatabase) {
        note("view-too-many", "a database has more views than the app allows; the rest were left out", { id });
        break;
      }
      const parsed = isObject(item) && typeof item["position"] === "string" && item["position"].length <= 200 ? View.safeParse(item["view"]) : null;
      if (!parsed?.success || parsed.data.databaseId !== id || viewIds.has(parsed.data.id) || !isId(parsed.data.id)) {
        note("view-invalid", "a view isn't valid, and was left out", { id });
        continue;
      }
      const v = parsed.data;
      const view = {
        ...mapWidths(v, (c) => (mine(c) ? c : undefined)),
        filters: v.filters.filter((f) => mine(f.propertyId)),
        sorts: v.sorts.filter((x) => mine(x.propertyId)),
        hiddenPropertyIds: v.hiddenPropertyIds.filter((h) => kept.has(h)),
        ...(v.groupByPropertyId === undefined || kept.has(v.groupByPropertyId) ? {} : { groupByPropertyId: undefined }),
      };
      if (view.groupByPropertyId === undefined) delete (view as { groupByPropertyId?: string }).groupByPropertyId;
      if (view.filters.length !== v.filters.length || view.sorts.length !== v.sorts.length || view.hiddenPropertyIds.length !== v.hiddenPropertyIds.length || Object.keys(view.columnWidths ?? {}).length !== Object.keys(v.columnWidths ?? {}).length || view.groupByPropertyId !== v.groupByPropertyId) {
        note("view-reference-invalid", "a view named a property its database doesn't have; that part was left out", { id });
      }
      viewIds.add(v.id);
      views.push({ position: item["position"] as string, view });
    }

    const rows: ExportRow[] = [];
    const rowIds = new Set<string>();
    for (const item of Array.isArray(value["rows"]) ? value["rows"] : []) {
      if (rows.length >= limits.rowsPerDatabase) {
        note("row-too-many", "a database has more rows than the app allows; the rest were left out", { id });
        break;
      }
      if (!isObject(item) || !isId(item["id"]) || pages.get(item["id"])?.parentId !== id || pages.get(item["id"])?.kind !== "row" || rowIds.has(item["id"])) {
        note("row-invalid", "a row record isn't of a row of its database, and was left out", { id });
        continue;
      }
      const cells: Record<string, unknown> = {};
      for (const [key, cell] of Object.entries(isObject(item["cells"]) ? item["cells"] : {})) {
        const property = kept.get(key);
        if (property === undefined) continue;
        // Only values a person could have written are kept, a deleted property's included: it can be restored.
        // (cellProblem refuses a formula, rollup or relation cell: those aren't written directly.)
        if (cellProblem({ ...property, deletedAt: null }, cell, people) !== null) {
          note("cell-invalid", `a cell of ${property.name} isn't valid, and was left out`, { id: item["id"] });
          continue;
        }
        cells[key] = cell;
      }
      const unconverted: Record<string, unknown> = {};
      // A value kept aside from a type change: the property as it was, and the value it held then.
      for (const [key, aside] of Object.entries(isObject(item["unconverted"]) ? item["unconverted"] : {})) {
        if (!kept.has(key)) continue;
        // Only a value a person could have written, under the property as it was: nothing naming other databases or rows.
        const was = isObject(aside) ? Property.safeParse(aside["property"]) : null;
        const held = isObject(aside) ? aside["value"] : undefined;
        if (!was?.success || was.data.id !== key || cellProblem({ ...was.data, deletedAt: null }, held, people) !== null) {
          note("cell-invalid", "a value kept from a type change isn't valid, and was left out", { id: item["id"] });
          continue;
        }
        unconverted[key] = { property: was.data, value: (aside as Record<string, unknown>)["value"] };
      }
      rowIds.add(item["id"]);
      rows.push({ id: item["id"], cells, unconverted });
    }
    for (const row of rowsOf.get(id) ?? []) if (!rowIds.has(row) && rows.length < limits.rowsPerDatabase) rows.push({ id: row, cells: {}, unconverted: {} });

    const keptRows = new Set(rows.map((r) => r.id));
    const edges: ExportEdge[] = [];
    const edgeIds = new Set<string>();
    for (const item of Array.isArray(value["edges"]) ? value["edges"] : []) {
      if (edgeCount >= limits.edges) {
        note("edge-too-many", "the export has more links between rows than an import takes; the rest were left out", { id });
        break;
      }
      if (!isObject(item)) continue;
      const property = kept.get(item["propertyId"] as string);
      const to = pages.get(item["toRow"] as string);
      const fromKept = keptRows.has(item["fromRow"] as string);
      if (!isId(item["id"]) || edgeIds.has(item["id"]) || property?.type !== "relation" || !fromKept || to?.kind !== "row" || to.parentId !== property.targetDatabaseId) {
        note("edge-invalid", "a link between rows isn't valid, and was left out", { id });
        continue;
      }
      edgeIds.add(item["id"]);
      edgeCount += 1;
      edges.push({ id: item["id"], propertyId: property.id, fromRow: item["fromRow"] as string, toRow: to.id });
    }
    databases.push({ id, properties, formulas, views, rows, edges });
  }
  for (const p of pages.values()) {
    if (p.kind === "database" && !seenDatabases.has(p.id)) {
      databases.push({ id: p.id, properties: [], formulas: [], views: [], rows: (rowsOf.get(p.id) ?? []).slice(0, limits.rowsPerDatabase).map((r) => ({ id: r, cells: {}, unconverted: {} })), edges: [] });
      note("database-missing", "a database's _exact record is missing; it comes back with its rows but no properties", { id: p.id });
    }
  }

  // Comments.
  const threads = new Map<string, ExportThread[]>();
  for await (const { value } of records("comments")) {
    const record = value as Partial<CommentsRecord>;
    if (!isId(record.pageId) || !pages.has(record.pageId) || !Array.isArray(record.threads) || threads.has(record.pageId)) {
      note("comments-invalid", "comments of a page that isn't in the export were left out");
      continue;
    }
    const list: ExportThread[] = [];
    const threadIds = new Set<string>();
    for (const t of record.threads.slice(0, limits.threadsPerPage)) {
      const thread = readThread(t, limits, (detail) => note("comment-invalid", detail, { id: record.pageId as string }));
      if (thread !== null && !threadIds.has(thread.id)) {
        threadIds.add(thread.id);
        list.push(thread);
      }
    }
    if (list.length > 0) threads.set(record.pageId, list);
  }

  if (unnoted > 0) notes.push({ code: "notes-more", detail: `${unnoted} more notes like these weren't kept` });
  return { manifest, pages: [...pages.values()], bodies, databases, threads, files, notes };
}

function readThread(t: unknown, limits: OursLimits, problem: (detail: string) => void): ExportThread | null {
  if (!isObject(t) || !isId(t["id"]) || !(t["blockId"] === null || isId(t["blockId"])) || !isText(t["quote"], 10_000) || !isTime(t["createdAt"]) || !(t["resolvedAt"] === null || isTime(t["resolvedAt"]))) {
    problem("a comment thread isn't valid, and was left out");
    return null;
  }
  const offset = (v: unknown) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : null);
  let start = offset(t["start"]);
  let end = offset(t["end"]);
  if (start === null || end === null || end < start) [start, end] = [null, null];
  const comments: ExportComment[] = [];
  for (const c of (Array.isArray(t["comments"]) ? t["comments"] : []).slice(0, limits.commentsPerThread)) {
    if (!isObject(c) || !isId(c["id"]) || !(c["authorId"] === null || isId(c["authorId"])) || !isText(c["authorName"], 200) || !isTime(c["createdAt"]) || !(c["editedAt"] === null || isTime(c["editedAt"]))) {
      problem("a comment isn't valid, and was left out");
      continue;
    }
    try {
      const body = parseComment(c["body"]);
      if (body.textContent.length > MAX_COMMENT_CHARS) throw new RangeError("too long");
      comments.push({ id: c["id"], authorId: c["authorId"], authorName: c["authorName"], createdAt: c["createdAt"], editedAt: c["editedAt"], body: body.toJSON() });
    } catch {
      problem("a comment's text isn't valid, and was left out");
    }
  }
  if (comments.length === 0) return null;
  return { id: t["id"], blockId: t["blockId"], start, end, quote: t["quote"], createdAt: t["createdAt"], resolvedAt: t["resolvedAt"], comments };
}
