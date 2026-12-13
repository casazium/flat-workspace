import { toStored } from "@workspace/formula";
import { Property, View } from "@workspace/schema";
import { keyAfter } from "@workspace/schema/order";
import { formulaReferences, titlePropertyId } from "@workspace/schema/title";
import type { Block, Cell, Inline, Template, TemplatePage, TemplateProperty, TemplateRow } from "./types.ts";

/** A node of our document format as JSON (packages/editor's schema). */
export type DocJson = { type: string; attrs?: Record<string, unknown>; content?: DocJson[]; text?: string; marks?: { type: string; attrs?: Record<string, unknown> }[] };

/** What a copy needs from whoever makes it: new ids, the person's day and id, and where it goes among its siblings. */
export type Fill = {
  /** A new id for the page, database or row a template names `key`; a row's key is its database's, "/", and its own. */
  pageId: (key: string) => string;
  /** A new property id (`p_` and 22 to 61 id characters) for the property `key` names: its database's key, ".", its own. */
  propertyId: (key: string) => string;
  /** A new id for a view or a link between rows, by a key unique within the template. */
  otherId: (key: string) => string;
  /** The person's own date, YYYY-MM-DD. */
  today: string;
  /** The person's user id, for "me" mentions and person cells. */
  me: string;
  /** The sort key of the sibling the copy goes after, or null to go first. */
  afterKey: string | null;
};

export type CopiedPage = { id: string; parentId: string | null; title: string; kind: "page" | "database" | "row"; sortKey: string };

/** What a copy writes, in an order that can be written as it is: parents before children, properties before the views, rows and formulas that name them. */
export type Copy = {
  /** The copy's top page; its parent is wherever the copy goes (null in `pages`). */
  top: string;
  pages: CopiedPage[];
  bodies: { pageId: string; doc: DocJson }[];
  properties: { id: string; databaseId: string; position: string; property: Property }[];
  formulas: { propertyId: string; databaseId: string; source: string }[];
  views: { id: string; databaseId: string; position: string; view: View }[];
  rows: { id: string; databaseId: string; cells: Record<string, unknown> }[];
  edges: { id: string; propertyId: string; databaseId: string; fromRow: string; toRow: string }[];
};

/** A template that can't be copied: a mistake in the template itself, which the package's tests rule out. */
export class TemplateError extends Error {
  override name = "TemplateError";
}

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether `text` is a real day written YYYY-MM-DD. */
export function isDay(text: string): boolean {
  const m = DAY.exec(text);
  if (m === null) return false;
  return utcDay(Number(m[1]), Number(m[2]) - 1, Number(m[3])) === text;
}

/** The day `date` of `month` (0-based, may overflow) of `year`, YYYY-MM-DD. setUTCFullYear, since Date.UTC reads 0 to 99 as 1900 to 1999. */
function utcDay(year: number, month: number, date: number): string {
  const at = new Date(0);
  at.setUTCFullYear(year, month, date);
  return at.toISOString().slice(0, 10);
}

/** `day` plus `offset` days, YYYY-MM-DD, counted on the calendar (no clock, so no daylight-saving surprise). */
export function addDays(day: string, offset: number): string {
  if (!isDay(day)) throw new RangeError(`not a day: ${JSON.stringify(day)}`);
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return utcDay(y, m - 1, d + offset);
}

/** Every page of a template, the top first, parents before their children. */
export function pagesOf(page: TemplatePage): TemplatePage[] {
  const out: TemplatePage[] = [];
  const stack = [page];
  while (stack.length > 0) {
    const next = stack.shift()!;
    out.push(next);
    if (next.kind === "page") stack.push(...(next.children ?? []));
  }
  return out;
}

type Database = Extract<TemplatePage, { kind: "database" }>;

/** Makes the document of a body, with block ids unique within the page. */
function documentOf(blocks: readonly Block[], fill: Fill, pageIds: ReadonlyMap<string, string>, template: string): DocJson {
  let next = 0;
  const id = () => `t${(next++).toString(36)}`;
  const inline = (parts: readonly Inline[]): DocJson[] =>
    parts.flatMap((part): DocJson[] => {
      if (typeof part === "string") return part === "" ? [] : [{ type: "text", text: part }];
      if ("bold" in part) return [{ type: "text", text: part.bold, marks: [{ type: "bold" }] }];
      if ("link" in part) return [{ type: "text", text: part.link, marks: [{ type: "link", attrs: { href: part.href } }] }];
      if ("me" in part) return [{ type: "mention", attrs: { kind: "user", targetId: fill.me } }];
      return [{ type: "mention", attrs: { kind: "date", targetId: addDays(fill.today, part.day) } }];
    });
  const paragraph = (parts: readonly Inline[]): DocJson => {
    const content = inline(parts);
    return { type: "paragraph", attrs: { id: id() }, ...(content.length === 0 ? {} : { content }) };
  };
  const item = (parts: readonly Inline[]): DocJson => ({ type: "listItem", attrs: { id: id() }, content: [paragraph(parts)] });
  const block = (b: Block): DocJson => {
    switch (b.type) {
      case "paragraph":
        return paragraph(b.text);
      case "heading": {
        const content = inline(b.text);
        return { type: "heading", attrs: { id: id(), level: b.level }, ...(content.length === 0 ? {} : { content }) };
      }
      case "bullets":
        return { type: "bulletList", attrs: { id: id() }, content: b.items.map(item) };
      case "numbered":
        return { type: "orderedList", attrs: { id: id(), start: 1 }, content: b.items.map(item) };
      case "todo":
        return { type: "todo", attrs: { id: id(), checked: b.checked === true }, content: [paragraph(b.text)] };
      case "toggle":
        return { type: "toggle", attrs: { id: id() }, content: [paragraph(b.text), ...b.body.map(block)] };
      case "quote":
        return { type: "quote", attrs: { id: id() }, content: [paragraph(b.text)] };
      case "callout":
        return { type: "callout", attrs: { id: id(), icon: b.icon }, content: [paragraph(b.text)] };
      case "divider":
        return { type: "divider", attrs: { id: id() } };
      case "table":
        return {
          type: "table",
          attrs: { id: id() },
          content: b.rows.map((row, r) => ({
            type: "tableRow",
            content: row.map((cell) => {
              const content = inline(cell);
              return { type: "tableCell", attrs: { header: r === 0, align: null }, content: [{ type: "paragraph", ...(content.length === 0 ? {} : { content }) }] };
            }),
          })),
        };
      case "pageLink": {
        const target = pageIds.get(b.page);
        if (target === undefined) throw new TemplateError(`${template}: a link to ${b.page}, which isn't one of its pages`);
        return { type: "pageLink", attrs: { id: id(), pageId: target } };
      }
    }
  };
  const content = blocks.map(block);
  // A document holds at least one block: an empty body is one empty paragraph, as a new page is.
  return { type: "doc", content: content.length === 0 ? [paragraph([])] : content };
}

/**
 * The copy of `template` that `fill` describes: every page, database, property, view, row and link with a new id, the
 * day and the person filled in, and each formula in its stored form. Throws TemplateError if the template itself is
 * wrong (a key it doesn't define, a formula that doesn't read), and RangeError if `fill.today` isn't a day.
 */
export function instantiate(template: Template, fill: Fill): Copy {
  if (!isDay(fill.today)) throw new RangeError(`not a day: ${JSON.stringify(fill.today)}`);
  const wrong = (why: string) => new TemplateError(`${template.id}: ${why}`);
  const all = pagesOf(template.page);
  const databases = all.filter((p): p is Database => p.kind === "database");
  const byKey = new Map<string, TemplatePage>();
  for (const page of all) {
    if (byKey.has(page.key)) throw wrong(`two pages are called ${page.key}`);
    byKey.set(page.key, page);
  }
  const pageIds = new Map(all.map((p) => [p.key, fill.pageId(p.key)]));
  const rowIds = new Map<string, string>();
  for (const database of databases) {
    for (const row of database.rows) {
      const key = `${database.key}/${row.key}`;
      if (rowIds.has(key)) throw wrong(`two rows of ${database.key} are called ${row.key}`);
      rowIds.set(key, fill.pageId(key));
    }
  }
  const propertyIds = new Map<string, string>();
  for (const database of databases) {
    for (const p of database.properties) {
      const key = `${database.key}.${p.key}`;
      if (propertyIds.has(key)) throw wrong(`two properties of ${database.key} are called ${p.key}`);
      propertyIds.set(key, fill.propertyId(key));
    }
  }
  const databaseOf = (key: string): Database => {
    const found = byKey.get(key);
    if (found?.kind !== "database") throw wrong(`${key} isn't one of its databases`);
    return found;
  };
  const propertyOf = (database: Database, key: string): { id: string; property: TemplateProperty } => {
    const property = database.properties.find((p) => p.key === key);
    if (property === undefined) throw wrong(`${database.key} has no property ${key}`);
    return { id: propertyIds.get(`${database.key}.${key}`)!, property };
  };

  const copy: Copy = { top: pageIds.get(template.page.key)!, pages: [], bodies: [], properties: [], formulas: [], views: [], rows: [], edges: [] };
  // Pages, parents first, each after the last sibling written under the same parent.
  const lastKey = new Map<string | null, string | null>([[null, fill.afterKey]]);
  const keyUnder = (parent: string | null): string => {
    const key = keyAfter(lastKey.get(parent) ?? null);
    lastKey.set(parent, key);
    return key;
  };
  const parents = new Map<string, string | null>([[template.page.key, null]]);
  for (const page of all) if (page.kind === "page") for (const child of page.children ?? []) parents.set(child.key, pageIds.get(page.key)!);
  for (const page of all) {
    const id = pageIds.get(page.key)!;
    const parentId = parents.get(page.key)!;
    copy.pages.push({ id, parentId, title: page.title, kind: page.kind, sortKey: keyUnder(parentId) });
    if (page.kind === "page") copy.bodies.push({ pageId: id, doc: documentOf(page.body, fill, pageIds, template.id) });
  }
  for (const database of databases) {
    const databaseId = pageIds.get(database.key)!;
    for (const row of database.rows) {
      const id = rowIds.get(`${database.key}/${row.key}`)!;
      copy.pages.push({ id, parentId: databaseId, title: row.title, kind: "row", sortKey: keyUnder(databaseId) });
      if (row.body !== undefined) copy.bodies.push({ pageId: id, doc: documentOf(row.body, fill, pageIds, template.id) });
    }
  }

  // Properties, in the order the template lists them.
  for (const database of databases) {
    const databaseId = pageIds.get(database.key)!;
    let position: string | null = null;
    const made: Property[] = [];
    for (const p of database.properties) {
      const id = propertyIds.get(`${database.key}.${p.key}`)!;
      const base = { id, name: p.name, version: 0, deletedAt: null };
      let raw: unknown;
      switch (p.type) {
        case "number":
          raw = { ...base, type: p.type, format: p.format ?? "plain" };
          break;
        case "select":
        case "multiSelect":
          raw = { ...base, type: p.type, options: p.options.map((o) => ({ id: o.key, name: o.name })) };
          break;
        case "relation": {
          const target = databaseOf(p.database);
          const back = p.backlink === undefined ? undefined : propertyOf(target, p.backlink);
          if (back !== undefined && (back.property.type !== "relation" || back.property.database !== database.key || back.property.backlink !== p.key)) {
            throw wrong(`${database.key}.${p.key} and ${target.key}.${p.backlink} don't link back to each other`);
          }
          raw = { ...base, type: p.type, targetDatabaseId: pageIds.get(target.key)!, ...(back === undefined ? {} : { backlinkPropertyId: back.id }) };
          break;
        }
        case "rollup": {
          const relation = propertyOf(database, p.relation);
          if (relation.property.type !== "relation") throw wrong(`${database.key}.${p.key} rolls up ${p.relation}, which isn't a relation`);
          const target = databaseOf(relation.property.database);
          const targetId = p.target === "title" ? titlePropertyId(pageIds.get(target.key)!) : propertyOf(target, p.target).id;
          raw = { ...base, type: p.type, relationPropertyId: relation.id, targetPropertyId: targetId, aggregate: p.aggregate };
          break;
        }
        default:
          raw = { ...base, type: p.type };
      }
      const parsed = Property.safeParse(raw);
      if (!parsed.success) throw wrong(`${database.key}.${p.key} isn't a property: ${parsed.error.issues[0]!.message}`);
      position = keyAfter(position);
      copy.properties.push({ id, databaseId, position, property: parsed.data });
      made.push(parsed.data);
    }
    // Formulas, read against the database's properties and its rows' names, as the device and the server read them.
    const context = formulaReferences(databaseId, made);
    for (const p of database.properties) {
      if (p.type !== "formula") continue;
      const stored = toStored([{ t: "text", text: p.formula }], context, "");
      if (!stored.ok) throw wrong(`the formula of ${database.key}.${p.key} doesn't read: ${stored.errors[0]!.code}`);
      copy.formulas.push({ propertyId: propertyIds.get(`${database.key}.${p.key}`)!, databaseId, source: stored.source });
    }
    let viewPosition: string | null = null;
    database.views.forEach((v, i) => {
      const ref = (key: string) => (key === "title" ? "title" : propertyOf(database, key).id);
      if (v.groupBy !== undefined) {
        const group = propertyOf(database, v.groupBy);
        if (group.property.type !== "select") throw wrong(`${database.key}'s view ${v.name} groups by ${v.groupBy}, which isn't a select`);
      }
      const raw = {
        id: fill.otherId(`${database.key}#${i}`),
        databaseId,
        name: v.name,
        type: v.type,
        filters: [],
        sorts: (v.sorts ?? []).map((s) => ({ propertyId: ref(s.property), direction: s.direction })),
        ...(v.groupBy === undefined ? {} : { groupByPropertyId: propertyOf(database, v.groupBy).id }),
        hiddenPropertyIds: (v.hidden ?? []).map((key) => propertyOf(database, key).id),
      };
      const parsed = View.safeParse(raw);
      if (!parsed.success) throw wrong(`${database.key}'s view ${v.name} isn't a view: ${parsed.error.issues[0]!.message}`);
      viewPosition = keyAfter(viewPosition);
      copy.views.push({ id: parsed.data.id, databaseId, position: viewPosition, view: parsed.data });
    });
    for (const row of database.rows) copy.rows.push({ id: rowIds.get(`${database.key}/${row.key}`)!, databaseId, cells: cellsOf(database, row, fill, propertyOf, wrong) });
  }

  // Links between rows, from the side the template writes them on; the server adds the way back of a two-way link.
  const linked = new Set<string>();
  for (const database of databases) {
    for (const row of database.rows) {
      for (const [key, targets] of Object.entries(row.links ?? {})) {
        const relation = propertyOf(database, key);
        if (relation.property.type !== "relation") throw wrong(`${database.key}/${row.key} links through ${key}, which isn't a relation`);
        const target = databaseOf(relation.property.database);
        const from = rowIds.get(`${database.key}/${row.key}`)!;
        for (const targetKey of targets) {
          const to = rowIds.get(`${target.key}/${targetKey}`);
          if (to === undefined) throw wrong(`${database.key}/${row.key} links to ${targetKey}, which isn't a row of ${target.key}`);
          // The same pair written from both sides of a two-way link would be refused as already linked.
          const back = relation.property.backlink === undefined ? null : `${propertyOf(target, relation.property.backlink).id}:${to}:${from}`;
          const pair = `${relation.id}:${from}:${to}`;
          if (linked.has(pair) || (back !== null && linked.has(back))) throw wrong(`${database.key}/${row.key} links to ${targetKey} twice`);
          linked.add(pair);
          copy.edges.push({ id: fill.otherId(`${database.key}/${row.key}>${key}>${targetKey}`), propertyId: relation.id, databaseId: pageIds.get(database.key)!, fromRow: from, toRow: to });
        }
      }
    }
  }
  return copy;
}

/** A row's cells as stored: each the value its property takes, by its new id. */
function cellsOf(
  database: Database,
  row: TemplateRow,
  fill: Fill,
  propertyOf: (database: Database, key: string) => { id: string; property: TemplateProperty },
  wrong: (why: string) => TemplateError,
): Record<string, unknown> {
  const cells: Record<string, unknown> = {};
  for (const [key, cell] of Object.entries(row.cells ?? {})) {
    const { id, property } = propertyOf(database, key);
    const value = valueOf(property, cell);
    if (value === undefined) throw wrong(`${database.key}/${row.key}'s ${key} can't hold ${JSON.stringify(cell)}`);
    cells[id] = value;
  }
  return cells;

  function valueOf(property: TemplateProperty, cell: Cell): unknown {
    switch (property.type) {
      case "text":
        return typeof cell === "string" ? cell : undefined;
      case "url":
        return typeof cell === "string" && URL.canParse(cell) ? cell : undefined;
      case "number":
        return typeof cell === "number" && Number.isFinite(cell) ? cell : undefined;
      case "checkbox":
        return typeof cell === "boolean" ? cell : undefined;
      case "date":
        return typeof cell === "object" && "day" in cell ? addDays(fill.today, cell.day) : undefined;
      case "person":
        return typeof cell === "object" && "person" in cell ? fill.me : undefined;
      case "select":
        return typeof cell === "object" && "option" in cell && property.options.some((o) => o.key === cell.option) ? cell.option : undefined;
      case "multiSelect":
        return typeof cell === "object" && "options" in cell && cell.options.length > 0 && new Set(cell.options).size === cell.options.length && cell.options.every((k) => property.options.some((o) => o.key === k))
          ? [...cell.options]
          : undefined;
      default:
        // Relations, rollups and formulas aren't written as cells.
        return undefined;
    }
  }
}
