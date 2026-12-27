import { parseDoc } from "@workspace/editor";
import { displayText, toDisplay } from "@workspace/formula";
import type { Property } from "@workspace/schema";
import { mapColumns } from "@workspace/schema/view-parts";
import { formulaReferences } from "@workspace/schema/title";
import { stringify } from "yaml";
import { writeMarkdown, type Loss, type Names } from "../markdown.ts";
import { encodeCsv } from "./csv.ts";
import {
  FORMAT,
  FORMAT_VERSION,
  MANIFEST,
  SHARD_BYTES,
  shardName,
  ZONE,
  type CommentsRecord,
  type ExportAttachment,
  type ExportDatabase,
  type ExportPage,
  type ExportPerson,
  type ExportThread,
  type FileRecord,
  type HashRecord,
  type Manifest,
  type PageRecord,
  type Shard,
} from "./format.ts";
import { filePath, foldName, href, placePages, relative, type Place } from "./names.ts";
import { cellTexts } from "./values.ts";

/**
 * Writes a workspace as the export's files (docs/design/workspace-export.md). It reads from an `ExportSource` one page
 * or database at a time and hands each file to an `ExportSink` as soon as it is made, so memory stays flat as the
 * workspace grows; the server's export job (PR 3) gives it a source over a snapshot and a sink that zips.
 *
 * The source decides what the exporter may see: its pages are those they can open, its attachments those the server
 * would serve them, its people those the export names. The writer still keeps to that set: an edge, a link, a mention or
 * a file outside it is never written with what it names.
 */

export type ExportSource = {
  readonly workspace: { readonly id: string; readonly name: string };
  /** When the snapshot was taken; also the clock TODAY and NOW are read at. */
  readonly exportedAt: string;
  readonly exporter: ExportPerson;
  readonly people: readonly ExportPerson[];
  /** Every page, database and row in the export, without bodies. */
  readonly pages: readonly ExportPage[];
  readonly attachments: readonly ExportAttachment[];
  /** Kinds of data left out, in words, and files left out by name. */
  readonly leftOut: readonly string[];
  readonly filesLeftOut: readonly string[];
  /** A page's or row's body as JSON of our schema, or null when it has none. */
  readonly body: (pageId: string) => Promise<unknown>;
  /** A database's properties, formulas, views, rows and edges (mirrors left out). */
  readonly database: (databaseId: string) => Promise<ExportDatabase>;
  readonly threads: (pageId: string) => Promise<readonly ExportThread[]>;
};

export type ExportSink = {
  readonly text: (path: string, text: string) => Promise<void>;
  /** An attachment's bytes, which the sink reads itself. Called once per path. */
  readonly file: (path: string, attachment: ExportAttachment) => Promise<void>;
};

export type ExportResult = {
  readonly manifest: Manifest;
  /** Pages whose Markdown couldn't hold everything, and what: `_exact` keeps it. */
  readonly lost: ReadonlyMap<string, readonly Loss[]>;
  /** Bodies that weren't valid documents of our schema, written to `_exact` as they were, with no Markdown. */
  readonly invalid: readonly string[];
};

const encoder = new TextEncoder();
/** No line folding, and no anchors or aliases: readers refuse aliases, and an object named twice is written twice. */
const YAML_OPTIONS = { lineWidth: 0, aliasDuplicateObjects: false } as const;

export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** JSON lines of one kind, in files of at most SHARD_BYTES. */
class Shards {
  private readonly max: number;
  private readonly counts = new Map<Shard, number>();
  private readonly open = new Map<Shard, { lines: string[]; bytes: number }>();
  private readonly sink: ExportSink;

  constructor(sink: ExportSink, max: number) {
    this.sink = sink;
    this.max = max;
  }

  async add(kind: Shard, record: unknown): Promise<void> {
    const line = `${JSON.stringify(record)}\n`;
    const size = encoder.encode(line).length;
    const current = this.open.get(kind) ?? { lines: [], bytes: 0 };
    if (current.lines.length > 0 && current.bytes + size > this.max) {
      await this.flush(kind);
      return this.add(kind, record);
    }
    current.lines.push(line);
    current.bytes += size;
    this.open.set(kind, current);
  }

  async flush(kind: Shard): Promise<void> {
    const current = this.open.get(kind);
    if (current === undefined || current.lines.length === 0) return;
    const n = (this.counts.get(kind) ?? 0) + 1;
    this.counts.set(kind, n);
    this.open.delete(kind);
    await this.sink.text(shardName(kind, n), current.lines.join(""));
  }

  async close(): Promise<void> {
    for (const kind of [...this.open.keys()]) await this.flush(kind);
  }
}

/** Front matter and text, as one Markdown file. */
function markdownFile(front: Record<string, unknown>, body: string): string {
  return `---\n${stringify(front, YAML_OPTIONS)}---\n\n${body}${body === "" ? "" : "\n"}`;
}

/** Whether a body holds anything: not null, and not one empty paragraph. */
function hasContent(doc: unknown): boolean {
  if (doc === null || typeof doc !== "object") return false;
  const content = (doc as { content?: unknown[] }).content ?? [];
  if (content.length === 0) return false;
  if (content.length > 1) return true;
  const only = content[0] as { type?: string; content?: unknown[] };
  return !(only.type === "paragraph" && (only.content ?? []).length === 0);
}

/** A property's settings as the schema file shows them, readable without ids where a name will do. */
function describe(property: Property, database: ExportDatabase, titles: ReadonlyMap<string, string>, places: ReadonlyMap<string, Place>): Record<string, unknown> {
  const out: Record<string, unknown> = { id: property.id, name: property.name, type: property.type };
  if (property.type === "number") out["format"] = property.format;
  if (property.type === "select" || property.type === "multiSelect") out["options"] = property.options.map((o) => ({ id: o.id, name: o.name, ...(o.color === undefined ? {} : { color: o.color }) }));
  if (property.type === "relation") {
    out["target"] = { id: property.targetDatabaseId, title: titles.get(property.targetDatabaseId) ?? null, path: places.get(property.targetDatabaseId)?.dir ?? null };
    if (property.backlinkPropertyId !== undefined) out["backlink"] = property.backlinkPropertyId;
  }
  if (property.type === "rollup") Object.assign(out, { relation: property.relationPropertyId, target: property.targetPropertyId, aggregate: property.aggregate });
  if (property.type === "formula") {
    const formula = database.formulas.find((f) => f.propertyId === property.id);
    const refs = formulaReferences(database.id, database.properties.map((p) => p.property));
    if (formula !== undefined) {
      out["formula"] = displayText(toDisplay(formula.source, refs), refs);
      out["stored"] = formula.source;
      if (formula.disabled) out["disabled"] = true;
    }
  }
  if (property.type === "formula" || property.type === "rollup") out["computed"] = true;
  return out;
}

type Json = Record<string, unknown>;

/**
 * A document with nothing outside the export named in it: a link to a page or a file the export doesn't hold becomes
 * text, as the Markdown has it, so no id of anything the exporter can't see is written, in `_exact` either.
 */
export function withinExport(doc: unknown, pages: ReadonlySet<string>, files: ReadonlySet<string>): unknown {
  const walk = (node: unknown): unknown => {
    if (typeof node !== "object" || node === null) return node;
    const n = node as Json;
    const attrs = (n["attrs"] ?? {}) as Json;
    const text = (t: string): Json[] => (t === "" ? [] : [{ type: "text", text: t }]);
    if (n["type"] === "pageLink" && !pages.has(String(attrs["pageId"]))) return { type: "paragraph", attrs: { id: attrs["id"] ?? null }, content: text("a page") };
    if (n["type"] === "mention" && attrs["kind"] === "page" && !pages.has(String(attrs["targetId"]))) return { type: "text", text: "a page" };
    if ((n["type"] === "image" || n["type"] === "file") && attrs["attachmentId"] !== null && attrs["attachmentId"] !== undefined && !files.has(String(attrs["attachmentId"]))) {
      return { type: "paragraph", attrs: { id: attrs["id"] ?? null }, content: text(String((n["type"] === "image" ? attrs["alt"] : attrs["name"]) ?? "")) };
    }
    return Array.isArray(n["content"]) ? { ...n, content: n["content"].map(walk) } : n;
  };
  return walk(doc);
}

/** Databases held with their rows at once, beyond those one database's relations reach. */
const RECENT_DATABASES = 2;

/** Every person a document names. */
function mentioned(doc: unknown, into: Set<string>): void {
  if (typeof doc !== "object" || doc === null) return;
  const n = doc as Json;
  const attrs = (n["attrs"] ?? {}) as Json;
  if (n["type"] === "mention" && attrs["kind"] === "user" && typeof attrs["targetId"] === "string") into.add(attrs["targetId"]);
  if (Array.isArray(n["content"])) for (const c of n["content"]) mentioned(c, into);
}

const byKey = <T>(key: (x: T) => string) => (a: T, b: T) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);

export type WriteOptions = { readonly shardBytes?: number };

export async function writeWorkspace(source: ExportSource, sink: ExportSink, options: WriteOptions = {}): Promise<ExportResult> {
  const nowMs = Date.parse(source.exportedAt);
  if (!Number.isSafeInteger(nowMs)) throw new RangeError("exportedAt must be a time");

  // Rows belong to an exported database; a row whose database isn't in the export has nowhere to go.
  // Everything in a fixed order, whatever order the source gives it, so the same workspace makes the same bytes.
  const given = new Map(source.pages.map((p) => [p.id, p]));
  const pages = source.pages.filter((p) => p.kind !== "row" || (p.parentId !== null && given.get(p.parentId)?.kind === "database")).sort(byKey((p) => p.id));
  const byId = new Map(pages.map((p) => [p.id, p]));
  const places = placePages(pages);
  const people = new Map(source.people.map((p) => [p.id, p.name]));
  const named = new Set<string>([source.exporter.id]);
  const shards = new Shards(sink, options.shardBytes ?? SHARD_BYTES);
  const lost = new Map<string, Loss[]>();
  const invalid: string[] = [];
  const counts = { pages: 0, databases: 0, rows: 0, files: 0, comments: 0 };

  // Files: only those of exported pages, once per path however a file system compares paths.
  const files = new Map<string, string>();
  const written = new Set<string>();
  const pathOf = new Map<string, string>();
  for (const attachment of [...source.attachments].sort(byKey((a) => a.id))) {
    if (!byId.has(attachment.pageId)) continue;
    const wanted = filePath(attachment.sha256, attachment.name);
    const path = pathOf.get(foldName(wanted)) ?? wanted;
    pathOf.set(foldName(wanted), path);
    files.set(attachment.id, path);
    await shards.add("files", { attachment, path } satisfies FileRecord);
    counts.files += 1;
    if (!written.has(path)) {
      written.add(path);
      await sink.file(path, attachment);
    }
  }

  const names: Names = { user: (id) => people.get(id) ?? null, page: (id) => byId.get(id)?.title ?? null };
  // Siblings as the tree places them: a page whose parent isn't exported is among the top's.
  const parentOf = (page: ExportPage) => (page.parentId !== null && byId.has(page.parentId) && page.parentId !== page.id ? page.parentId : null);
  const siblings = new Map<string | null, ExportPage[]>();
  for (const page of pages) {
    const list = siblings.get(parentOf(page)) ?? [];
    list.push(page);
    siblings.set(parentOf(page), list);
  }
  const orderOf = new Map<string, number>();
  for (const list of siblings.values()) {
    list.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : 1));
    list.forEach((p, i) => orderOf.set(p.id, i + 1));
  }
  const order = (page: ExportPage) => orderOf.get(page.id)!;
  const inPages = new Set(byId.keys());
  const inFiles = new Set(files.keys());
  // A row's file is written only when it has text or pages under it; a link to any other row goes to its database's CSV.
  const rowFiles = new Set<string>();
  const bodyOf = async (id: string) => {
    const given = await source.body(id);
    return given === null || given === undefined ? given : withinExport(given, inPages, inFiles);
  };
  for (const page of pages) {
    if (page.kind !== "row") continue;
    // Judged on the body as it will be written: a row whose only block named something hidden has no file.
    if ((siblings.get(page.id) ?? []).length > 0 || hasContent(await bodyOf(page.id))) rowFiles.add(page.id);
  }
  // Each database as the export holds it, with what its rollups reach checked across databases.
  // Properties are kept once read; rows only for the last databases used, so memory doesn't grow with how many there are.
  const properties = new Map<string, ExportDatabase["properties"]>();
  const recent = new Map<string, ExportDatabase>();
  const load = async (id: string): Promise<ExportDatabase> => {
    const found = recent.get(id) ?? (await source.database(id));
    recent.delete(id);
    recent.set(id, found);
    if (recent.size > RECENT_DATABASES) recent.delete(recent.keys().next().value!);
    properties.set(id, found.properties);
    return found;
  };
  const propertiesOf = async (id: string) => properties.get(id) ?? (await load(id)).properties;
  /** Whether a property of a database leans on a database outside the export: a relation to one, or a rollup through or onto one. */
  const leansOutside = async (databaseId: string, propertyId: string, depth = 0): Promise<boolean> => {
    if (depth > 8) return true;
    const own = await propertiesOf(databaseId);
    const property = own.find((p) => p.property.id === propertyId)?.property;
    if (property?.type === "relation") return byId.get(property.targetDatabaseId)?.kind !== "database";
    if (property?.type !== "rollup") return false;
    const relation = own.find((p) => p.property.id === property.relationPropertyId)?.property;
    if (relation?.type !== "relation" || byId.get(relation.targetDatabaseId)?.kind !== "database") return true;
    return leansOutside(relation.targetDatabaseId, property.targetPropertyId, depth + 1);
  };
  const exportedDatabase = async (id: string): Promise<ExportDatabase> => {
    const database = await load(id);
    const outside = new Set<string>();
    for (const { property } of database.properties) if (await leansOutside(id, property.id)) outside.add(property.id);
    return keepExported(database, byId, outside);
  };
  const hash = async (path: string, text: string, of: HashRecord["of"]) => {
    await shards.add("hashes", { path, sha256: await sha256(text), of } satisfies HashRecord);
    await sink.text(path, text);
  };

  for (const page of pages) {
    const place = places.get(page.id)!;
    const doc = await bodyOf(page.id);
    mentioned(doc, named);
    let path: string | null = null;
    const hasKids = (siblings.get(page.id) ?? []).length > 0;
    if (page.kind === "database") counts.databases += 1;
    else if (page.kind === "row") counts.rows += 1;
    else counts.pages += 1;
    // The body as our schema writes it, so an export of what was read back is the same, byte for byte.
    let exact: unknown = doc ?? null;
    let node: ReturnType<typeof parseDoc> | null = null;
    try {
      node = parseDoc(doc ?? { type: "doc", content: [{ type: "paragraph" }] });
      if (doc !== null && doc !== undefined) exact = node.toJSON();
    } catch {
      invalid.push(page.id);
    }
    if (place.file !== null && (page.kind === "page" || hasContent(doc) || hasKids)) {
      let body = "";
      if (node !== null) {
        const from = place.file;
        const written = writeMarkdown(node, names, {
          page: (id) => {
            const to = places.get(id);
            const linked = byId.get(id);
            const rowDatabase = linked?.kind === "row" && !rowFiles.has(id) ? places.get(linked.parentId!) : undefined;
            const target = rowDatabase !== undefined ? rowDatabase.csv : (to?.file ?? to?.csv ?? null);
            return target === null ? null : href(relative(from, target));
          },
          file: (id) => {
            const to = files.get(id);
            return to === undefined ? null : href(relative(from, to));
          },
        });
        body = written.markdown;
        if (written.lost.length > 0) lost.set(page.id, [...written.lost]);
      }
      const front: Record<string, unknown> = { id: page.id, title: page.title };
      if (page.icon !== null) front["icon"] = page.icon;
      front["order"] = order(page);
      front["created"] = page.createdAt;
      front["updated"] = page.updatedAt;
      if (page.private) front["private"] = true;
      path = place.file;
      await hash(path, markdownFile(front, body), { kind: "page", id: page.id });
    }
    await shards.add("pages", { page, doc: exact, path } satisfies PageRecord);

    const chronological = byKey<{ createdAt: string; id: string }>((x) => `${x.createdAt}\u0000${x.id}`);
    const threads = [...(await source.threads(page.id))]
      .map((t) => ({ ...t, comments: t.comments.map((c) => ({ ...c, body: withinExport(c.body, inPages, inFiles) })).sort(chronological) }))
      .sort(chronological);
    for (const t of threads) for (const c of t.comments) {
      if (c.authorId !== null) named.add(c.authorId);
      mentioned(c.body, named);
    }
    if (threads.length > 0) {
      counts.comments += threads.reduce((n, t) => n + t.comments.length, 0);
      await shards.add("comments", { pageId: page.id, threads } satisfies CommentsRecord);
    }

    if (page.kind === "database") await writeDatabase(page, place);
  }

  async function writeDatabase(page: ExportPage, place: Place): Promise<void> {
    const database = await exportedDatabase(page.id);
    // The databases its relations reach, and theirs, for rollups: each only as far as the export holds it.
    const related: ExportDatabase[] = [];
    const queue = [database];
    const seen = new Set([database.id]);
    while (queue.length > 0) {
      const next = queue.shift()!;
      for (const { property } of next.properties) {
        if (property.type !== "relation" || seen.has(property.targetDatabaseId) || byId.get(property.targetDatabaseId)?.kind !== "database") continue;
        seen.add(property.targetDatabaseId);
        const target = await exportedDatabase(property.targetDatabaseId);
        related.push(target);
        queue.push(target);
      }
    }
    await shards.add("databases", database);
    // The people its cells name, and the values kept from type changes.
    const typeOf = new Map(database.properties.map((p) => [p.property.id, p.property.type]));
    const addPeople = (value: unknown) => {
      for (const v of Array.isArray(value) ? value : [value]) if (typeof v === "string") named.add(v);
    };
    for (const row of database.rows) {
      for (const [key, value] of Object.entries(row.cells)) if (typeOf.get(key) === "person") addPeople(value);
      for (const aside of Object.values(row.unconverted)) {
        const kept = aside as { property?: { type?: string }; value?: unknown };
        if (kept.property?.type === "person") addPeople(kept.value);
      }
    }

    const shown = [...database.properties].filter((p) => p.property.deletedAt === null).sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0));
    const texts = cellTexts(database, related, byId, source.people, nowMs);
    const rows = database.rows.map((r) => byId.get(r.id)!).sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : 1));
    const table = [["id", "Name", ...shown.map((p) => p.property.name)], ...rows.map((row) => [row.id, row.title, ...shown.map((p) => texts.text(row.id, p.property))])];
    await hash(place.csv!, encodeCsv(table), { kind: "csv", id: page.id });

    const titles = new Map([...byId.values()].filter((p) => p.kind === "database").map((p) => [p.id, p.title]));
    const schema = {
      database: { id: page.id, title: page.title },
      properties: shown.map((p) => describe(p.property, database, titles, places)),
      views: [...database.views].sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0)).map((v) => v.view),
    };
    await hash(place.schema!, stringify(schema, YAML_OPTIONS), { kind: "schema", id: page.id });
  }

  await shards.close();
  const manifest: Manifest = {
    format: FORMAT,
    version: FORMAT_VERSION,
    workspace: source.workspace,
    exportedAt: source.exportedAt,
    exportedBy: source.exporter,
    clock: { now: source.exportedAt, zone: ZONE },
    // The people the export names, by name only.
    people: [...source.people].filter((p) => named.has(p.id)).sort(byKey((p) => p.id)),
    counts,
    leftOut: source.leftOut,
    filesLeftOut: source.filesLeftOut,
  };
  await sink.text(MANIFEST, stringify(manifest, YAML_OPTIONS));
  return { manifest, lost, invalid };
}

/**
 * A database with only what the export holds, in a fixed order: its own exported rows, edges whose rows are both
 * exported, and no relation to a database outside it (nor rollups through one), so nothing hidden is named.
 */
export function keepExported(database: ExportDatabase, pages: ReadonlyMap<string, ExportPage>, outside: ReadonlySet<string> = new Set()): ExportDatabase {
  const mine = (id: string) => pages.get(id)?.kind === "row" && pages.get(id)?.parentId === database.id;
  const exported = (id: string) => pages.get(id)?.kind === "row";
  const hidden = new Set([...outside, ...database.properties.filter((p) => p.property.type === "relation" && pages.get(p.property.targetDatabaseId)?.kind !== "database").map((p) => p.property.id)]);
  const properties = database.properties.filter(({ property }) => !hidden.has(property.id) && !(property.type === "rollup" && hidden.has(property.relationPropertyId)));
  const kept = new Set(properties.map((p) => p.property.id));
  const position = byKey<{ position: string }>((x) => x.position);
  const typeOf = new Map(properties.map((p) => [p.property.id, p.property.type]));
  const sortedEntries = (record: Record<string, unknown>) => Object.fromEntries(Object.entries(record).filter(([k]) => kept.has(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  // A view names only kept properties, and a relation filter only exported rows.
  const named = (ref: string) => ref === "title" || kept.has(ref);
  const views = database.views.map(({ position: at, view }) => {
    const filters = view.filters.filter((f) => named(f.propertyId)).map((f) => (typeOf.get(f.propertyId) === "relation" && f.value !== undefined ? { ...f, value: (Array.isArray(f.value) ? f.value : [f.value]).filter((v) => typeof v === "string" && exported(v)) } : f));
    const { groupByPropertyId, ...rest } = mapColumns(view, (c) => (named(c) ? c : undefined));
    return { position: at, view: { ...rest, filters, sorts: view.sorts.filter((s) => named(s.propertyId)), hiddenPropertyIds: view.hiddenPropertyIds.filter((h) => kept.has(h)), ...(groupByPropertyId !== undefined && kept.has(groupByPropertyId) ? { groupByPropertyId } : {}) } as typeof view };
  });
  return {
    ...database,
    properties: [...properties].sort((a, b) => position(a, b) || byKey<typeof a>((x) => x.property.id)(a, b)),
    formulas: database.formulas.filter((f) => kept.has(f.propertyId)).sort(byKey((f) => f.propertyId)),
    views: views.sort((a, b) => position(a, b) || byKey<typeof a>((x) => x.view.id)(a, b)),
    rows: database.rows
      .filter((r) => mine(r.id))
      .map((r) => ({ ...r, cells: sortedEntries(r.cells), unconverted: sortedEntries(r.unconverted) }))
      .sort(byKey((r) => r.id)),
    edges: database.edges.filter((e) => kept.has(e.propertyId) && mine(e.fromRow) && exported(e.toRow)).sort(byKey((e) => e.id)),
  };
}
