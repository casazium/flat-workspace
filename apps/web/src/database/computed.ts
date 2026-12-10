import { cellValue, displayValue, evaluate, LANGUAGE_VERSION, type Cell, type RowSource, type SchemaSnapshot, type StoredValue, type Value, type ZoneData } from "@workspace/formula";
import type { FormulaDefinition, Property } from "@workspace/schema";
import { TITLE_NAME, titlePropertyId } from "@workspace/schema/title";
import { createContext, useContext } from "react";
import type { DatabaseContent, DatabaseData, DatabaseRow } from "../rows/databases.ts";
import type { Person } from "./cells.ts";
import { UTC } from "./views.ts";

/**
 * Relations, rollups and formulas on the device (M3 PR 5): what a database's computed cells hold, evaluated by
 * `packages/formula` over the database and every database its relations reach. The evaluator does no I/O; this module
 * gives it the device's rows as its `RowSource`.
 *
 * Each read of the database evaluates every computed cell afresh. The evaluator's incremental pass (`previous` and
 * `dirty`) waits for the 10,000-row measurement in M3 PR 7, which decides whether it is needed.
 */

/** Workspaces have no time zone yet (decision 0049): formulas read dates in UTC, as views do. */
export const UTC_ZONE: ZoneData = { name: "UTC", tzdataVersion: "none", initialOffsetSec: 0, transitions: [] };

/** A row a relation links to, as its cell shows it: removing the link takes `edgeId`. */
export type Link = { edgeId: string; id: string; title: string };

export type Computed = {
  /** A formula or rollup cell's result; undefined for any other property, or a row this database doesn't have. */
  cell: (rowId: string, propertyId: string) => Cell | undefined;
  /** The live rows a relation cell links to, in stored order. */
  links: (rowId: string, propertyId: string) => Link[];
  /** A database's live rows, for choosing which to link: this one or one its relations reach. */
  rows: (databaseId: string) => ReadonlyArray<{ id: string; title: string }>;
  /** A relation, formula or rollup cell as text: linked titles, or a result as `&` would spell it. */
  text: (rowId: string, property: Property) => string;
  /** A relation, formula or rollup cell as a sortable value: a relation is the list of its rows' titles. */
  value: (rowId: string, property: Property) => Value | State;
};

type State = { state: "calculating" | "updateRequired" | "notAvailable" };
/** Whether a computed value is one of the evaluator's states rather than a value. */
export const isState = (v: Value | State): v is State => typeof v === "object" && v !== null && "state" in v;

/** A cell in a state stands for its value in text: the evaluator's three states, in words. */
export const STATE_TEXT: Readonly<Record<"calculating" | "updateRequired" | "notAvailable", string>> = {
  calculating: "Calculating…",
  updateRequired: "Needs a newer app",
  notAvailable: "Not available",
};

const EMPTY: Value = { t: "empty", date: false };

/** What a row stores for a property, as the formula readers take it: a person's names, the rest as written. */
function storedValue(row: DatabaseRow, property: Property, names: ReadonlyMap<string, string>): StoredValue {
  const raw = row.cells[property.id];
  if (raw === undefined || raw === null) return null;
  if (property.type === "person") {
    const ids = Array.isArray(raw) ? raw : [raw];
    return ids.flatMap((id) => (typeof id === "string" && names.has(id) ? [names.get(id)!] : []));
  }
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") return raw;
  return Array.isArray(raw) && raw.every((v) => typeof v === "string") ? (raw as string[]) : null;
}

/**
 * Evaluates every relation, rollup and formula of `data` on its rows. `nowMs` is the time TODAY and NOW read. A guest's
 * database is evaluated as a database guest's (M3 PR 6c): a rollup of a database they can't read counts no rows, and
 * the server's graph status says what their databases can't show (formula semantics, section 12).
 */
export function computeDatabase(data: DatabaseData, people: readonly Person[], nowMs: number = Date.now()): Computed {
  const databases: DatabaseContent[] = [data, ...data.related];
  const names = new Map(people.map((p) => [p.id, p.name]));
  const byId = new Map(databases.map((d) => [d.id, d]));
  const rows = new Map<string, { database: DatabaseContent; row: DatabaseRow }>();
  for (const database of databases) for (const row of database.rows) rows.set(row.id, { database, row });
  const titles = new Map(databases.map((d) => [titlePropertyId(d.id), d.id]));
  const properties = new Map<string, Property>();
  for (const database of databases) for (const p of database.properties) properties.set(p.property.id, p.property);

  /** A relation's live targets in the relation's target database, in stored order. */
  const links = (rowId: string, propertyId: string): Link[] => {
    const found = rows.get(rowId);
    const property = properties.get(propertyId);
    if (found === undefined || property?.type !== "relation") return [];
    return (found.database.edges[rowId]?.[propertyId] ?? []).flatMap((edge) => {
      const target = rows.get(edge.to);
      return target === undefined || target.database.id !== property.targetDatabaseId ? [] : [{ edgeId: edge.id, id: edge.to, title: target.row.title }];
    });
  };

  const schema: SchemaSnapshot = {
    databases: databases.map((d) => ({
      id: d.id,
      titlePropertyId: titlePropertyId(d.id),
      properties: [...d.properties.map((p) => p.property), { id: titlePropertyId(d.id), name: TITLE_NAME, type: "text", version: 0, deletedAt: null }],
    })),
  };
  const source: RowSource = {
    rowIds: (databaseId) => byId.get(databaseId)?.rows.map((r) => r.id) ?? [],
    getValue: (rowId, propertyId) => {
      const found = rows.get(rowId);
      if (found === undefined) return null;
      if (titles.get(propertyId) === found.database.id) return found.row.title;
      const property = properties.get(propertyId);
      return property === undefined ? null : storedValue(found.row, property, names);
    },
    getEdges: (rowId, relationId) => links(rowId, relationId).map((l) => l.id),
  };
  const definitions = new Map<string, FormulaDefinition>();
  for (const d of databases) for (const definition of d.definitions) definitions.set(definition.propertyId, definition);

  let cells: ReadonlyMap<string, Cell> = new Map();
  try {
    cells = evaluate({
      schema,
      definitions,
      rows: source,
      // A guest's read set is the databases on the device; the evaluator keys its reuse on it, not on any secret.
      readSet: { hash: data.guest === undefined ? "member" : "guest" },
      ...(data.guest === undefined ? { principal: "member" as const } : { principal: "databaseGuest" as const, graphStatus: data.guest.graphStatus }),
      clock: { nowUtcMs: nowMs },
      zone: UTC_ZONE,
      maxLanguageVersion: LANGUAGE_VERSION,
    }).cells;
  } catch {
    // Input the evaluator refuses (a schema this app can't read, say) leaves every computed cell empty, not the page broken.
  }
  const cell = (rowId: string, propertyId: string) => cells.get(`${rowId}\u0000${propertyId}`);

  const value: Computed["value"] = (rowId, property) => {
    if (property.type === "relation") {
      const titled = links(rowId, property.id).flatMap((l) => (l.title === "" ? [] : [l.title]));
      return titled.length === 0 ? EMPTY : { t: "list", items: titled };
    }
    const found = cell(rowId, property.id);
    if (found === undefined) return EMPTY;
    const read = cellValue(found);
    return read.kind === "value" ? read.value : { state: read.kind };
  };
  return {
    cell,
    links,
    rows: (databaseId) => byId.get(databaseId)?.rows ?? [],
    value,
    text: (rowId, property) => {
      if (property.type === "relation") return links(rowId, property.id).map((l) => l.title || "Untitled").join(", ");
      const v = value(rowId, property);
      return isState(v) ? STATE_TEXT[v.state] : displayValue(v, UTC);
    },
  };
}

/** The open database's computed cells, for the cells that show them; null where nothing is computed (tests, mostly). */
export const ComputedContext = createContext<Computed | null>(null);
export const useComputed = () => useContext(ComputedContext);
