import type { ExportDatabase, ExportPage, ExportThread } from "@workspace/export/workspace";
import { rewriteRefs } from "@workspace/formula";
import type { Property, View } from "@workspace/schema";
import { mapColumns } from "@workspace/schema/view-parts";
import { titlePropertyId } from "@workspace/schema/title";
import type { ReadNote, ReadWorkspace } from "./read.ts";

/**
 * An export read back, with every id made new (docs/design/workspace-export.md, "Importing it back"). The import job
 * gives `newId`, which hashes each id with the job's so the job's plan stays deterministic and an archive can't name
 * anything already in the destination; this rewrites every reference from one map, so nothing points where it didn't.
 *
 * - Derived ids are derived again: a database's title property is `titlePropertyId` of its new id, wherever named.
 * - Block ids and select option ids are scoped to their page or property, so they stay as they are.
 * - A person stays only where `person` says they're someone the destination has; anyone else becomes their name, as
 *   text. A comment's author is never anyone: the importer writes it, with the author's name kept in its text.
 * - A reference to anything not in the export is written as text, and noted.
 */

export type IdKind = "page" | "property" | "view" | "edge" | "thread" | "comment" | "attachment";

export type RemapOptions = {
  readonly newId: (kind: IdKind, id: string) => string;
  /** A person's id in the destination, or null when they aren't there. */
  readonly person: (id: string) => string | null;
};

type Json = Record<string, unknown>;

export function remapWorkspace(read: ReadWorkspace, options: RemapOptions): ReadWorkspace {
  const notes: ReadNote[] = [...read.notes];
  const pageIds = new Map(read.pages.map((p) => [p.id, options.newId("page", p.id)]));
  const fileIds = new Map(read.files.map((f) => [f.attachment.id, options.newId("attachment", f.attachment.id)]));
  const names = new Map(read.manifest.people.map((p) => [p.id, p.name]));
  const properties = new Map<string, string>();
  for (const database of read.databases) {
    const newDb = pageIds.get(database.id)!;
    properties.set(titlePropertyId(database.id), titlePropertyId(newDb));
    for (const { property } of database.properties) properties.set(property.id, options.newId("property", property.id));
  }
  const page = (id: string) => pageIds.get(id);
  const prop = (id: string) => properties.get(id);

  const pages: ExportPage[] = read.pages.map((p) => ({ ...p, id: page(p.id)!, parentId: p.parentId === null ? null : (page(p.parentId) ?? null) }));

  const text = (t: string): Json => ({ type: "text", text: t });
  const textBlock = (t: string, id: unknown): Json => ({ type: "paragraph", attrs: { id: id ?? null }, content: t === "" ? [] : [text(t)] });
  const body = (node: unknown, pageId: string): unknown => {
    if (Array.isArray(node)) return node.map((n) => body(n, pageId));
    if (typeof node !== "object" || node === null) return node;
    const n = node as Json;
    const attrs = (n["attrs"] ?? {}) as Json;
    switch (n["type"]) {
      case "pageLink": {
        const to = page(attrs["pageId"] as string);
        if (to !== undefined) return { ...n, attrs: { ...attrs, pageId: to } };
        notes.push({ code: "link-outside", detail: "a link to a page that isn't in the export became text", id: pageId });
        return textBlock("a page", attrs["id"]);
      }
      case "image":
      case "file": {
        const id = attrs["attachmentId"] as string | null;
        if (id === null) return n;
        const to = fileIds.get(id);
        if (to !== undefined) return { ...n, attrs: { ...attrs, attachmentId: to } };
        notes.push({ code: "file-outside", detail: "a file that isn't in the export became text", id: pageId });
        return textBlock(String((n["type"] === "image" ? attrs["alt"] : attrs["name"]) ?? ""), attrs["id"]);
      }
      case "mention": {
        const target = attrs["targetId"] as string;
        if (attrs["kind"] === "page") {
          const to = page(target);
          if (to !== undefined) return { ...n, attrs: { ...attrs, targetId: to } };
          return text("a page");
        }
        if (attrs["kind"] === "user") {
          const to = options.person(target);
          if (to !== null) return { ...n, attrs: { ...attrs, targetId: to } };
          return text(`@${names.get(target) ?? "someone"}`);
        }
        return n;
      }
      default:
        return n["content"] === undefined ? n : { ...n, content: body(n["content"], pageId) };
    }
  };
  // Block ids travel with their blocks; a paragraph standing in for a block keeps that block's id.
  const bodies = new Map<string, unknown>();
  for (const [id, doc] of read.bodies) bodies.set(page(id)!, doc === null ? null : body(doc, id));

  const personCell = (value: unknown): unknown => {
    const ids = (Array.isArray(value) ? value : [value]).flatMap((v) => (typeof v === "string" && options.person(v) !== null ? [options.person(v)!] : []));
    return Array.isArray(value) ? ids : (ids[0] ?? null);
  };
  const remapProperty = (p: Property): Property | null => {
    const base = { ...p, id: prop(p.id)! };
    if (p.type === "relation") {
      const { backlinkPropertyId, ...rest } = base as Extract<Property, { type: "relation" }>;
      const back = backlinkPropertyId === undefined ? undefined : prop(backlinkPropertyId);
      return { ...rest, targetDatabaseId: page(p.targetDatabaseId)!, ...(back === undefined ? {} : { backlinkPropertyId: back }) };
    }
    // The reader checks a rollup reaches what it names; one that still doesn't map is never written with an archive's id.
    if (p.type === "rollup") {
      const relation = prop(p.relationPropertyId);
      const target = prop(p.targetPropertyId);
      return relation === undefined || target === undefined ? null : ({ ...base, type: "rollup", relationPropertyId: relation, targetPropertyId: target } as Property);
    }
    return base as Property;
  };

  const databases: ExportDatabase[] = read.databases.map((database) => {
    const types = new Map(database.properties.map((p) => [p.property.id, p.property.type]));
    // Only references that map: the reader already left out any that don't, and nothing is written with an archive's id.
    const ref = (id: string): string | undefined => (id === "title" ? id : prop(id));
    const filterValue = (propertyId: string, value: unknown) => {
      if (types.get(propertyId) === "person") return personCell(value);
      if (types.get(propertyId) === "relation") return (Array.isArray(value) ? value : [value]).flatMap((v) => (typeof v === "string" && page(v) !== undefined ? [page(v)!] : []));
      return value;
    };
    const views = database.views.map(({ position, view }) => ({
      position,
      view: {
        ...mapColumns(view, ref),
        id: options.newId("view", view.id),
        databaseId: page(database.id)!,
        filters: view.filters.flatMap((f) => {
          const to = ref(f.propertyId);
          return to === undefined ? [] : [{ ...f, propertyId: to, ...(f.value === undefined ? {} : { value: filterValue(f.propertyId, f.value) }) }];
        }),
        sorts: view.sorts.flatMap((x) => {
          const to = ref(x.propertyId);
          return to === undefined ? [] : [{ ...x, propertyId: to }];
        }),
        ...(view.groupByPropertyId === undefined || ref(view.groupByPropertyId) === undefined ? {} : { groupByPropertyId: ref(view.groupByPropertyId) }),
        hiddenPropertyIds: view.hiddenPropertyIds.flatMap((h) => ref(h) ?? []),
      } as View,
    }));
    const formulas = database.formulas.map((f) => {
      const rewritten = rewriteRefs(f.source, properties);
      if (!rewritten.ok) notes.push({ code: "formula-unmapped", detail: "a formula couldn't be moved to the new ids; it comes back empty", id: f.propertyId });
      return { ...f, propertyId: prop(f.propertyId)!, source: rewritten.ok ? rewritten.source : "", languageVersion: rewritten.ok ? f.languageVersion : 1 };
    });
    return {
      id: page(database.id)!,
      properties: database.properties.flatMap(({ position, property }) => {
        const moved = remapProperty(property);
        return moved === null ? [] : [{ position, property: moved }];
      }),
      formulas,
      views,
      rows: database.rows.map((row) => ({
        id: page(row.id)!,
        cells: Object.fromEntries(Object.entries(row.cells).map(([k, v]) => [prop(k)!, types.get(k) === "person" ? personCell(v) : v])),
        // A value kept aside from a type change: the property as it was, under its new id, and its people mapped as a cell's are.
        unconverted: Object.fromEntries(
          Object.entries(row.unconverted).flatMap(([k, v]) => {
            const kept = v as { property: Property; value: unknown } | null;
            if (kept === null || typeof kept !== "object" || prop(k) === undefined) return [];
            return [[prop(k)!, { property: { ...kept.property, id: prop(k)! }, value: kept.property.type === "person" ? personCell(kept.value) : kept.value }]];
          }),
        ),
      })),
      edges: database.edges.map((e) => ({ id: options.newId("edge", e.id), propertyId: prop(e.propertyId)!, fromRow: page(e.fromRow)!, toRow: page(e.toRow)! })),
    };
  });

  const threads = new Map<string, ExportThread[]>();
  for (const [pageId, list] of read.threads) {
    threads.set(
      page(pageId)!,
      list.map((t) => ({
        ...t,
        id: options.newId("thread", t.id),
        comments: t.comments.map((c) => ({ ...c, id: options.newId("comment", c.id), authorId: null, body: body(c.body, pageId) })),
      })),
    );
  }
  const files = read.files.map((f) => ({ ...f, attachment: { ...f.attachment, id: fileIds.get(f.attachment.id)!, pageId: page(f.attachment.pageId)! } }));
  return { manifest: read.manifest, pages, bodies, databases, threads, files, notes };
}
