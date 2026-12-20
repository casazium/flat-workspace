import { cellValue, createZoneContext, displayValue, evaluate, LANGUAGE_VERSION, type Cell, type RowSource, type SchemaSnapshot, type StoredValue, type ZoneData } from "@workspace/formula";
import type { FormulaDefinition, Property } from "@workspace/schema";
import { TITLE_NAME, titlePropertyId } from "@workspace/schema/title";
import type { ExportDatabase, ExportPage, ExportPerson } from "./format.ts";

/**
 * A database's cells as text, for its CSV (docs/design/workspace-export.md, "Databases"): each written as a person
 * would type it, and formula and rollup cells computed by packages/formula over the exported rows only, as a member's
 * device computes them (apps/web's computed.ts), with the clock and zone the manifest records.
 */

/** Workspaces have no time zone yet (decision 0049): formulas and dates read in UTC, as the app's views do. */
export const UTC_ZONE: ZoneData = { name: "UTC", tzdataVersion: "none", initialOffsetSec: 0, transitions: [] };

/** What the evaluator answers with instead of a value, in words. */
export const STATE_TEXT: Readonly<Record<string, string>> = {
  calculating: "Calculating…",
  updateRequired: "Needs a newer app",
  notAvailable: "Not available",
};

export type CellTexts = {
  /** A cell of `rowId` as text; "" for nothing. */
  readonly text: (rowId: string, property: Property) => string;
};

/** A stored value as the formula readers take it: a person's name, the rest as written. */
function storedValue(raw: unknown, property: Property, names: ReadonlyMap<string, string>): StoredValue {
  if (raw === undefined || raw === null) return null;
  if (property.type === "person") {
    const ids = Array.isArray(raw) ? raw : [raw];
    return ids.flatMap((id) => (typeof id === "string" && names.has(id) ? [names.get(id)!] : []));
  }
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") return raw;
  return Array.isArray(raw) && raw.every((v) => typeof v === "string") ? (raw as string[]) : null;
}

/** A writable cell as a person would type it. */
export function storedText(raw: unknown, property: Property, names: ReadonlyMap<string, string>): string {
  if (raw === undefined || raw === null) return "";
  switch (property.type) {
    case "select":
      return property.options.find((o) => o.id === raw)?.name ?? "";
    case "multiSelect":
      return Array.isArray(raw) ? raw.map((id) => property.options.find((o) => o.id === id)?.name ?? "").filter((n) => n !== "").join(", ") : "";
    case "person": {
      const ids = Array.isArray(raw) ? raw : [raw];
      return ids.map((id) => (typeof id === "string" ? (names.get(id) ?? "") : "")).filter((n) => n !== "").join(", ");
    }
    case "checkbox":
      return raw === true ? "true" : raw === false ? "false" : "";
    case "number":
      return typeof raw === "number" && Number.isFinite(raw) ? String(raw) : "";
    default:
      return typeof raw === "string" ? raw : "";
  }
}

/**
 * The cells of `database`, with `related` the exported databases its relations and rollups reach. Edges to rows not
 * among them are left out, as are rows of a database that isn't: a rollup over rows the exporter can't open counts none.
 */
export function cellTexts(database: ExportDatabase, related: readonly ExportDatabase[], pages: ReadonlyMap<string, ExportPage>, people: readonly ExportPerson[], nowMs: number): CellTexts {
  const databases = [database, ...related.filter((d) => d.id !== database.id)];
  const names = new Map(people.map((p) => [p.id, p.name]));
  const byId = new Map(databases.map((d) => [d.id, d]));
  const rows = new Map<string, { database: ExportDatabase; cells: Readonly<Record<string, unknown>> }>();
  for (const d of databases) for (const row of d.rows) if (pages.get(row.id)?.parentId === d.id) rows.set(row.id, { database: d, cells: row.cells });
  const titles = new Map(databases.map((d) => [titlePropertyId(d.id), d.id]));
  const properties = new Map<string, Property>();
  for (const d of databases) for (const p of d.properties) properties.set(p.property.id, p.property);
  const order = (id: string) => pages.get(id)?.sortKey ?? "";
  const rowIds = (d: ExportDatabase) =>
    d.rows
      .filter((r) => rows.has(r.id))
      .map((r) => r.id)
      .sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : a < b ? -1 : a > b ? 1 : 0));

  // Each edge, and its mirror under the backlink, which the server writes itself and the export leaves out.
  const edges = new Map<string, string[]>();
  const link = (from: string, propertyId: string, to: string) => {
    const property = properties.get(propertyId);
    const target = rows.get(to);
    const source = rows.get(from);
    const owns = source !== undefined && source.database.properties.some((p) => p.property.id === propertyId);
    if (property?.type !== "relation" || !owns || target === undefined || target.database.id !== property.targetDatabaseId) return;
    const k = `${from}\u0000${propertyId}`;
    const list = edges.get(k) ?? [];
    if (!list.includes(to)) list.push(to);
    edges.set(k, list);
  };
  for (const d of databases) {
    for (const edge of d.edges) {
      link(edge.fromRow, edge.propertyId, edge.toRow);
      const property = properties.get(edge.propertyId);
      if (property?.type === "relation" && property.backlinkPropertyId !== undefined) link(edge.toRow, property.backlinkPropertyId, edge.fromRow);
    }
  }
  const links = (rowId: string, propertyId: string) => edges.get(`${rowId}\u0000${propertyId}`) ?? [];

  const schema: SchemaSnapshot = {
    databases: databases.map((d) => ({
      id: d.id,
      titlePropertyId: titlePropertyId(d.id),
      properties: [...d.properties.map((p) => p.property), { id: titlePropertyId(d.id), name: TITLE_NAME, type: "text", version: 0, deletedAt: null }],
    })),
  };
  const source: RowSource = {
    rowIds: (databaseId) => {
      const d = byId.get(databaseId);
      return d === undefined ? [] : rowIds(d);
    },
    getValue: (rowId, propertyId) => {
      const found = rows.get(rowId);
      if (found === undefined) return null;
      if (titles.get(propertyId) === found.database.id) return pages.get(rowId)?.title ?? "";
      const property = properties.get(propertyId);
      return property === undefined ? null : storedValue(found.cells[propertyId], property, names);
    },
    getEdges: links,
  };
  const definitions = new Map<string, FormulaDefinition>();
  for (const d of databases) {
    for (const f of d.formulas) {
      definitions.set(f.propertyId, { propertyId: f.propertyId, databaseId: d.id, languageVersion: f.languageVersion, source: f.source, rev: 0, disabled: f.disabled, updatedBy: null, updatedAt: new Date(0).toISOString() });
    }
  }
  let cells: ReadonlyMap<string, Cell> = new Map();
  try {
    cells = evaluate({ schema, definitions, rows: source, readSet: { hash: "member" }, principal: "member", clock: { nowUtcMs: nowMs }, zone: UTC_ZONE, maxLanguageVersion: LANGUAGE_VERSION }).cells;
  } catch {
    // Input the evaluator refuses leaves every computed cell empty, as on a device; `_exact` never depends on these.
  }
  const zone = createZoneContext(UTC_ZONE, nowMs);
  return {
    text: (rowId, property) => {
      const found = rows.get(rowId);
      if (found === undefined) return "";
      if (property.type === "relation") return links(rowId, property.id).map((id) => pages.get(id)?.title || "Untitled").join(", ");
      if (property.type === "formula" || property.type === "rollup") {
        const cell = cells.get(`${rowId}\u0000${property.id}`);
        if (cell === undefined) return "";
        const read = cellValue(cell);
        return read.kind === "value" ? displayValue(read.value, zone) : (STATE_TEXT[read.kind] ?? "");
      }
      return storedText(found.cells[property.id], property, names);
    },
  };
}
