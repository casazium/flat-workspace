import { commentLength, MAX_COMMENT_CHARS, MAX_COMMENT_PARAGRAPHS, parseComment } from "@workspace/editor";
import type { ExportDatabase, ExportPage, ExportThread } from "@workspace/export/workspace";
import { remapWorkspace, type IdKind, type ReadNote, type ReadWorkspace } from "@workspace/import";
import { rewriteRefs } from "@workspace/formula";
import type { Property } from "@workspace/schema";
import { mapColumns } from "@workspace/schema/view-parts";
import { keyAfter } from "@workspace/schema/order";
import { createHash } from "node:crypto";
import { MAX_COMMENTS_PER_THREAD, MAX_THREADS_PER_PAGE } from "../upload/comments.ts";
import { hashOp, type Op, type Table } from "../upload/parse.ts";
import { attachmentIdFor, BATCH_OPS, BATCH_PAGES, pageIdFor, propertyIdFor, rowIdFor, type Batch, type Choices, type Left, type Made, type Plan, type ThreadWrite } from "./plan.ts";

/**
 * Importing a whole-workspace export (docs/design/workspace-export.md, "Importing it back"; decision 0119). The archive
 * was read and checked when the job was read (`readWorkspaceExport`); this plans what the job writes, as `planImport`
 * does for other formats: pure and deterministic, every id made from the job's and the archive's (a row's from its
 * database and its place there), so a job that stops and resumes writes exactly what it would have.
 *
 * - **Pages** first, parents before children, each with its body, its files and its comments, so a page never exists
 *   without them. Pages the exporter had in their Private section go into the importer's, whatever the destination.
 * - **Databases** next: properties (relations after the rest, as a relation names its target's database), formulas,
 *   rows' cells, relations' edges (the server writes their mirrors), views, as their filters name rows, and last the
 *   deletion of properties the export had deleted, which the server makes live first, as a member would.
 * - **Comments** are written by the importer, quietly, each starting with a line naming who wrote it and when. Their
 *   anchors are encoded against the body the batch stores, so they're made when the batch is written.
 */

/**
 * What the start route fixes for an export: who of its people the destination has, where Private pages go, and whether
 * its rows get ids in their order (decision 0211). A job an older server started doesn't say so, and keeps the ids it
 * began with: its later batches name rows its earlier ones wrote.
 */
export type OursChoices = { people: string[]; privateAfterKey: string | null; rowsInOrder?: true };

const hashed = (jobId: string, id: string, length: number): string => createHash("sha256").update(`${jobId}\u0000${id}`).digest("base64url").slice(0, length);

/**
 * A new id for an archive's id, derived from the job: an archive can never name anything already in the destination.
 *
 * A page's threads, and a thread's comments, are written in one transaction, so they share a time, and the app shows
 * them by time and then id. Their ids are the job's, then their place in `order` (oldest first), so they're shown in
 * the order they were written. One that `order` doesn't have comes after every one it has.
 *
 * A row in `rows` gets an id that sorts as its database's rows do, as an imported table's rows do (decisions 0210 and
 * 0211): a new device takes them in much faster.
 */
export function newIdFor(jobId: string, order: ReadonlyMap<string, number> = new Map(), rows: ReadonlyMap<string, RowPlace> = new Map()): (kind: IdKind, id: string) => string {
  const ranked = (prefix: string, kind: IdKind, id: string) => `${prefix}${hashed(jobId, `ours:${kind}`, 12)}${String(order.get(`${kind}:${id}`) ?? 9_999_999_999).padStart(10, "0")}${hashed(jobId, `ours:${kind}:${id}`, 10)}`;
  return (kind, id) => {
    const key = `ours:${kind}:${id}`;
    switch (kind) {
      case "page": {
        const row = rows.get(id);
        return row === undefined ? pageIdFor(jobId, key) : rowIdFor(jobId, `ours:${row.databaseId}`, row.place);
      }
      case "property":
        return propertyIdFor(jobId, key);
      case "attachment":
        return attachmentIdFor(jobId, key);
      case "view":
        return `v${hashed(jobId, key, 22)}`;
      case "edge":
        return `e${hashed(jobId, key, 22)}`;
      case "thread":
        return ranked("t", kind, id);
      case "comment":
        return ranked("c", kind, id);
    }
  };
}

/** Siblings by their sort key, and then by id, as the app shows them. */
const bySortKey = (a: ExportPage, b: ExportPage): number => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A row's database in the archive, and its place among that database's rows. */
type RowPlace = { readonly databaseId: string; readonly place: number };

/** Each database's rows, in the order the app shows them, by their ids in the archive. */
function rowPlaces(pages: readonly ExportPage[]): Map<string, RowPlace> {
  const places = new Map<string, RowPlace>();
  const next = new Map<string, number>();
  for (const row of pages.filter((p) => p.kind === "row" && p.parentId !== null).sort(bySortKey)) {
    const databaseId = row.parentId!;
    const place = next.get(databaseId) ?? 0;
    next.set(databaseId, place + 1);
    places.set(row.id, { databaseId, place });
  }
  return places;
}

/** Threads or comments by when they were written, and then by id. */
const oldestFirst = <T extends { createdAt: string; id: string }>(list: readonly T[]): T[] =>
  [...list].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

const op = (table: Table, id: string, data: Record<string, unknown>, opId: string, kind: "PUT" | "PATCH" = "PUT"): Op => {
  const base = { op: kind, table, id, data };
  return { ...base, opId, createdAt: 0, hash: hashOp(base) };
};

/** "Ann Smith, 3 March 2026 14:05 UTC": who wrote a comment and when, as its first line says. */
export function authorLine(name: string, at: string): string {
  const when = new Date(at);
  const day = when.toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const time = when.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "UTC" });
  return `${name.trim() === "" ? "Someone" : name.trim()}, ${day} ${time} UTC`;
}

const paragraph = (text: string) => ({ type: "paragraph", content: text === "" ? [] : [{ type: "text", text }] });

/**
 * A comment's body with the line naming its author first. A reply already at the longest a comment may be has its
 * text cut to make room, as plain text, and says so; null when it can't be read at all.
 */
/**
 * The first `units` UTF-16 units of a text, as the comment and quote limits count it, without splitting a character
 * made of two: one step, whatever the length.
 */
export function cutUnits(text: string, units: number): string {
  if (text.length <= units) return text;
  const cut = text.slice(0, Math.max(units, 0));
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

export function withAuthor(body: unknown, line: string): { body: unknown; cut: boolean } {
  const content = (body as { content?: unknown[] } | null)?.content ?? [];
  const whole = { type: "doc", content: [paragraph(line), ...content] };
  try {
    const doc = parseComment(whole);
    if (commentLength(doc) <= MAX_COMMENT_CHARS && doc.childCount <= MAX_COMMENT_PARAGRAPHS) return { body: whole, cut: false };
  } catch {
    // Read as plain text below.
  }
  let text = "";
  try {
    parseComment(body).descendants((n) => {
      if (n.isText) text += n.text;
      else if (n.isBlock && text !== "") text += " ";
      return true;
    });
  } catch {
    text = "";
  }
  const room = MAX_COMMENT_CHARS - line.length - 1;
  const kept = text.trim();
  // Two paragraphs, the line and the text: nothing is cut when only the paragraphs were too many.
  if (kept.length <= room) return { body: { type: "doc", content: kept === "" ? [paragraph(line)] : [paragraph(line), paragraph(kept)] }, cut: false };
  return { body: { type: "doc", content: [paragraph(line), paragraph(`${cutUnits(kept, room - 1)}…`)] }, cut: true };
}

/**
 * The pages in an order where each comes after its parent, siblings in their order in the export; a page whose parent
 * isn't there counts as at the top.
 */
function parentsFirst(pages: readonly ExportPage[]): ExportPage[] {
  const byParent = new Map<string | null, ExportPage[]>();
  const ids = new Set(pages.map((p) => p.id));
  for (const p of pages) {
    const parent = p.parentId !== null && ids.has(p.parentId) ? p.parentId : null;
    byParent.set(parent, [...(byParent.get(parent) ?? []), p]);
  }
  for (const list of byParent.values()) list.sort(bySortKey);
  const out: ExportPage[] = [];
  const stack = [...(byParent.get(null) ?? [])].reverse();
  while (stack.length > 0) {
    const p = stack.pop()!;
    out.push(p);
    stack.push(...[...(byParent.get(p.id) ?? [])].reverse());
  }
  return out;
}

/**
 * Properties in the order they can be written: relations after the rest, as they name another database; then formulas,
 * whose definitions are written later; rollups last, as they name a relation and a property of its target, which may be
 * any of these.
 */
const RANK: Partial<Record<Property["type"], number>> = { relation: 1, formula: 2, rollup: 3 };

function noteText(n: ReadNote): Left {
  return { path: n.path ?? n.id ?? "the export", what: n.code.startsWith("file") ? "attachment" : n.code.startsWith("database") || n.code.startsWith("row") || n.code.startsWith("property") ? "database" : "page", why: n.detail };
}

/** What a job importing an export writes. */
export function planExport(jobId: string, read: ReadWorkspace, choices: Choices): Plan {
  const ours: OursChoices = choices.ours ?? { people: [], privateAfterKey: null };
  const people = new Set(ours.people);
  // Threads and comments in the order they were written: each page's threads, and each thread's comments, oldest first.
  const order = new Map<string, number>();
  for (const list of read.threads.values()) {
    for (const t of oldestFirst(list)) {
      order.set(`thread:${t.id}`, order.size);
      for (const c of oldestFirst(t.comments)) order.set(`comment:${c.id}`, order.size);
    }
  }
  const mapped = remapWorkspace(read, { newId: newIdFor(jobId, order, ours.rowsInOrder === true ? rowPlaces(read.pages) : undefined), person: (id) => (people.has(id) ? id : null) });
  const { workspaceId, parentId: destination, scope: destinationScope, afterKey } = choices.destination;
  const left: Left[] = mapped.notes.map(noteText);
  const batches: Batch[] = [];
  const empty = (): Batch => ({ ops: [], bodies: [], attachments: [], items: [], rows: 0, rowRecords: [], replaces: [], guards: [], threads: [] });
  let batch = empty();
  const flush = () => {
    if (batch.ops.length > 0 || (batch.threads ?? []).length > 0) batches.push(batch);
    batch = empty();
  };
  /** What a batch writes: its operations, and its threads' (made when it's written). */
  const size = () => batch.ops.length + (batch.threads ?? []).reduce((n, t) => n + 1 + t.comments.length + (t.resolvedAt === null ? 0 : 1), 0);
  const room = (ops: number) => {
    if (size() > 0 && size() + ops > BATCH_OPS) flush();
  };
  const counts = { pages: 0, databases: 0, rows: 0, attachments: 0 };
  const top: Made[] = [];

  // Where each page goes: Private pages into the importer's Private section, the rest where the import goes.
  const pages = parentsFirst(mapped.pages);
  const byId = new Map(pages.map((p) => [p.id, p]));
  const placeOf = new Map<string, { scope: "workspace" | "private"; parent: string | null }>();
  let lastTop = afterKey;
  let lastPrivate = destinationScope === "private" ? null : ours.privateAfterKey;
  const titleOf = (p: ExportPage) => p.title;
  const filesByPage = new Map<string, typeof mapped.files[number][]>();
  for (const f of mapped.files) filesByPage.set(f.attachment.pageId, [...(filesByPage.get(f.attachment.pageId) ?? []), f]);
  const pageIds = new Set(pages.map((p) => p.id));
  for (const f of mapped.files) if (!pageIds.has(f.attachment.pageId)) left.push({ path: f.path, what: "attachment", why: "the page it belongs to isn't in the export" });

  for (const page of pages) {
    const parent = page.parentId === null ? undefined : placeOf.get(page.parentId);
    let place: { scope: "workspace" | "private"; parent: string | null };
    let sortKey: string;
    if (parent !== undefined && !(page.private && parent.scope !== "private")) {
      // A page goes where its parent went; under a Private parent it is Private, whatever the archive says.
      place = { scope: parent.scope, parent: page.parentId };
      sortKey = page.sortKey;
    } else if (page.private && destinationScope !== "private") {
      // A page from the exporter's Private section never lands where the whole workspace can see it.
      lastPrivate = keyAfter(lastPrivate);
      place = { scope: "private", parent: null };
      sortKey = lastPrivate;
    } else {
      lastTop = keyAfter(lastTop);
      place = { scope: destinationScope, parent: destination };
      sortKey = lastTop;
      top.push({ id: page.id, title: titleOf(page), kind: page.kind === "database" ? "database" : "page" });
    }
    placeOf.set(page.id, place);
    const threads = oldestFirst(mapped.threads.get(page.id) ?? []).slice(0, MAX_THREADS_PER_PAGE);
    const dropped = (mapped.threads.get(page.id)?.length ?? 0) - threads.length;
    if (dropped > 0) left.push({ path: page.title, what: "page", why: `${dropped} of its comment threads: a page has at most ${MAX_THREADS_PER_PAGE}` });
    const doc = mapped.bodies.get(page.id);
    const writes = threads.map((t) => threadWrite(t, page, doc, left)).filter((t): t is ThreadWrite => t !== null);
    const files = filesByPage.get(page.id) ?? [];
    room(1);
    if (batch.bodies.length >= BATCH_PAGES) flush();
    const data: Record<string, unknown> = { workspace_id: workspaceId, parent_id: place.parent, scope: place.scope, title: page.title, sort_key: sortKey, kind: page.kind };
    if (page.icon !== null) data["icon"] = page.icon;
    batch.ops.push(op("page", page.id, data, `page.${page.id}`));
    if (doc !== undefined && doc !== null && page.kind !== "database") batch.bodies.push({ pageId: page.id, doc: doc as never, hash: "" });
    for (const f of files) {
      batch.attachments.push({ id: f.attachment.id, path: f.path, pageId: page.id, name: f.attachment.name });
      counts.attachments++;
    }
    // Threads after their page, a batch at a time: the writer anchors them in the body this batch or an earlier one wrote.
    for (const t of writes) {
      room(1 + t.comments.length + (t.resolvedAt === null ? 0 : 1));
      batch.threads!.push(t);
    }
    if (page.kind === "row") counts.rows++;
    else if (page.kind === "database") counts.databases++;
    else counts.pages++;
  }
  flush();

  // Databases, in passes: what each pass names was written by an earlier one.
  const databases = mapped.databases.filter((d) => byId.get(d.id)?.kind === "database");
  const sectionOf = (id: string) => {
    const at = placeOf.get(id);
    return at === undefined ? null : `${at.scope}`;
  };
  const kept = (d: ExportDatabase, p: Property): boolean => {
    if (p.type !== "relation" && p.type !== "rollup") return true;
    const relation = p.type === "relation" ? p : d.properties.find((x) => x.property.id === (p as { relationPropertyId?: string }).relationPropertyId)?.property;
    if (relation === undefined || relation.type !== "relation") return true;
    // Relations link rows in one section (decision 0117).
    return sectionOf(relation.targetDatabaseId) === sectionOf(d.id);
  };
  const droppedProps = new Set<string>();
  for (const d of databases) {
    for (const { property } of d.properties) {
      if (kept(d, property)) continue;
      droppedProps.add(property.id);
      left.push({ path: titleOf(byId.get(d.id)!), what: "database", why: `the property "${property.name}" linked it with a database that is now in another section, so it was left out` });
    }
  }
  const properties = databases.flatMap((d) => d.properties.filter((p) => !droppedProps.has(p.property.id)).map((p) => ({ d, p })));
  properties.sort((a, b) => (RANK[a.p.property.type] ?? 0) - (RANK[b.p.property.type] ?? 0));
  // A property is made live and deleted at the end, as a member would: the server makes no property already deleted.
  for (const { d, p } of properties) {
    room(1);
    batch.ops.push(op("database_property", p.property.id, { database_id: d.id, position: p.position, property: { ...p.property, deletedAt: null } }, `property.${p.property.id}`));
  }
  // A formula naming a property left out would be refused: it comes back empty, and the result says so.
  const LEFT_OUT = "p_left_out_00000000000000";
  const leftOut = new Map([...droppedProps].map((id) => [id, LEFT_OUT]));
  for (const d of databases) {
    for (const f of d.formulas) {
      if (droppedProps.has(f.propertyId) || !properties.some((x) => x.p.property.id === f.propertyId)) continue;
      const checked = rewriteRefs(f.source, leftOut);
      const names = checked.ok && checked.source !== f.source;
      if (names) left.push({ path: titleOf(byId.get(d.id)!), what: "database", why: "a formula named a property that was left out, so it comes back empty" });
      room(1);
      batch.ops.push(op("formula_definition", f.propertyId, { database_id: d.id, language_version: f.languageVersion, source: names ? "" : f.source }, `formula.${f.propertyId}`));
      if (f.disabled) (batch.disabled ??= []).push(f.propertyId);
    }
  }
  for (const d of databases) {
    // Their cells in the same order: the archive lists them by the ids they had.
    const rows = ours.rowsInOrder === true ? [...d.rows].sort((a, b) => (a.id < b.id ? -1 : 1)) : d.rows;
    for (const row of rows) {
      if (!placeOf.has(row.id)) continue;
      const cells = Object.fromEntries(Object.entries(row.cells).filter(([k]) => !droppedProps.has(k)));
      room(1);
      batch.ops.push(op("row_values", row.id, { database_id: d.id, cells }, `row.${row.id}`));
      batch.rows++;
    }
  }
  // A link the server writes as another's mirror isn't written again: a two-way relation can hold it on both sides.
  const backlinkOf = new Map(properties.flatMap(({ p }) => (p.property.type === "relation" && p.property.backlinkPropertyId ? [[p.property.id, p.property.backlinkPropertyId] as const] : [])));
  const linked = new Set<string>();
  for (const d of databases) {
    for (const e of d.edges) {
      if (droppedProps.has(e.propertyId) || !placeOf.has(e.fromRow) || !placeOf.has(e.toRow)) continue;
      if (linked.has(`${e.propertyId}|${e.fromRow}|${e.toRow}`)) continue;
      linked.add(`${e.propertyId}|${e.fromRow}|${e.toRow}`);
      const back = backlinkOf.get(e.propertyId);
      if (back !== undefined && !droppedProps.has(back)) linked.add(`${back}|${e.toRow}|${e.fromRow}`);
      room(1);
      batch.ops.push(op("relation_edge", e.id, { database_id: d.id, property_id: e.propertyId, from_row: e.fromRow, to_row: e.toRow }, `edge.${e.id}`));
    }
  }
  for (const d of databases) {
    for (const v of d.views) {
      const view = v.view as typeof v.view & { groupByPropertyId?: string; hiddenPropertyIds?: string[] };
      if (view.groupByPropertyId !== undefined && droppedProps.has(view.groupByPropertyId)) {
        // A board grouped by a property left out has nothing to group by.
        left.push({ path: titleOf(byId.get(d.id)!), what: "database", why: `the view "${view.name}" was grouped by a property that was left out, so it was left out too` });
        continue;
      }
      const filters = (view.filters ?? []).filter((f) => !droppedProps.has(f.propertyId));
      const sorts = (view.sorts ?? []).filter((s) => !droppedProps.has(s.propertyId));
      const hidden = view.hiddenPropertyIds === undefined ? {} : { hiddenPropertyIds: view.hiddenPropertyIds.filter((id) => !droppedProps.has(id)) };
      room(1);
      batch.ops.push(op("database_view", view.id, { database_id: d.id, position: v.position, view: { ...mapColumns(view, (c) => (droppedProps.has(c) ? undefined : c)), filters, sorts, ...hidden } }, `view.${view.id}`));
    }
  }
  for (const { p } of properties) {
    if (p.property.deletedAt === null) continue;
    room(1);
    batch.ops.push(op("database_property", p.property.id, { property: p.property }, `delete.${p.property.id}`, "PATCH"));
  }
  flush();
  return { batches, left, counts, changes: { unchanged: 0, pages: 0, rows: 0 }, top };
}

/** The first block with an id, in document order: where a thread on the page as a whole is anchored. */
function firstBlockId(doc: unknown): string | null {
  const stack = [doc];
  while (stack.length > 0) {
    const n = stack.shift() as { attrs?: { id?: unknown }; content?: unknown[] } | null;
    if (n === null || typeof n !== "object") continue;
    if (typeof n.attrs?.id === "string" && n.attrs.id !== "") return n.attrs.id;
    stack.unshift(...(n.content ?? []));
  }
  return null;
}

/** A thread as the batch writes it, its comments in the order they were made, each naming its author. */
function threadWrite(t: ExportThread, page: ExportPage, doc: unknown, left: Left[]): ThreadWrite | null {
  const blockId = t.blockId ?? firstBlockId(doc);
  if (blockId === null) {
    left.push({ path: page.title, what: "page", why: "a comment thread on a page with nothing to anchor it to" });
    return null;
  }
  const comments = oldestFirst(t.comments).slice(0, MAX_COMMENTS_PER_THREAD);
  if (t.comments.length > comments.length) left.push({ path: page.title, what: "page", why: `${t.comments.length - comments.length} replies in one thread: a thread has at most ${MAX_COMMENTS_PER_THREAD}` });
  return {
    id: t.id,
    pageId: page.id,
    title: page.title,
    blockId,
    start: t.blockId === null ? null : t.start,
    end: t.blockId === null ? null : t.end,
    quote: t.quote,
    resolvedAt: t.resolvedAt,
    comments: comments.map((c) => {
      const written = withAuthor(c.body, authorLine(c.authorName, c.createdAt));
      if (written.cut) left.push({ path: page.title, what: "page", why: "a reply was cut to make room for the line naming its author" });
      return { id: c.id, body: written.body };
    }),
  };
}
