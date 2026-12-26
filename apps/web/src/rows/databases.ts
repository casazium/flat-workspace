import { FormulaDefinition, Property, View, isValidPropertyName, MAX_PROPERTY_NAME_UNITS, type PropertyType } from "@workspace/schema";
import { viewParts } from "@workspace/schema/view-parts";
import type { GraphStatus } from "@workspace/formula";
import type { Unconverted } from "@workspace/schema/cells";
import { keyAfter } from "@workspace/schema/order";
import type { GetAll } from "./queries.ts";
import { lastKey, randomId, sectionOf, type MakerOptions, type Section, type WriteDb, type WriteTx } from "./writes.ts";

/**
 * Databases on the device (M3 PR 3; docs/design/m3-databases.md, "The client"). A database is a page of kind
 * `database` with its properties and views; each of its rows is a page of kind `row` under it, with its cells in
 * `row_values`. Everything is read from and written to PowerSync's local tables, so a database works offline, and each
 * write reaches the server through the upload queue like a page's. The server checks every value again (decision 0047)
 * and refuses what it can't take; a refusal goes to "couldn't save".
 */

export type PropertyRow = { property: Property; position: string };
export type ViewRow = { view: View; position: string };
/** A row: its page, its cells keyed by property id, and what a type change set aside for it. */
export type DatabaseRow = {
  id: string;
  title: string;
  icon: string | null;
  sortKey: string;
  cells: Readonly<Record<string, unknown>>;
  unconverted: Readonly<Record<string, Unconverted>>;
};
/** A link from a row to a row of another database (or the same), through a relation property. */
export type Edge = { id: string; to: string };
/** A database's links: by row, then by relation property, in stored order (by edge id). */
export type EdgeMap = Readonly<Record<string, Readonly<Record<string, readonly Edge[]>>>>;
/**
 * What evaluating a database's rollups and formulas reads (M3 PR 5): its properties, including deleted ones (formulas
 * keep referring to them), its live rows and their links, and its formulas' definitions.
 */
export type DatabaseContent = {
  id: string;
  title: string;
  properties: PropertyRow[];
  rows: DatabaseRow[];
  edges: EdgeMap;
  definitions: FormulaDefinition[];
};
/**
 * A database as the table shows it: every property, deleted ones too (they can be restored), its views and live rows.
 * `related` holds every other database its relations reach, directly or through others, so rollups and relations can
 * be evaluated and shown on the device.
 */
export type DatabaseData = DatabaseContent & {
  workspaceId: string;
  scope: string;
  views: ViewRow[];
  related: DatabaseContent[];
  conflicts: FormulaConflict[];
  /**
   * Present when the device holds this database as a guest's (M3 PR 6c): formulas are evaluated as a database guest's,
   * with the server's graph status of these databases' formulas and rollups, since related databases the guest can't
   * read aren't on the device (formula semantics, section 12).
   */
  guest?: { graphStatus: ReadonlyMap<string, GraphStatus> };
};
/**
 * A formula edit of this person's that lost (M3 PR 5b): another edit reached the server first, so their source was
 * kept here rather than applied (write contract, section 5). Only its author's device holds it.
 */
export type FormulaConflict = { id: string; propertyId: string; source: string; languageVersion: number; baseRev: number; createdAt: string };
/** A database a relation may link to: a live one in the same workspace and section. */
export type DatabaseChoice = { id: string; title: string; propertyNames: string[] };
/** A row's page, opened on its own, with the database it is in. */
export type RowPage = { id: string; parentId: string; title: string; icon: string | null; sortKey: string; trashedAt: null; kind: "row"; databaseTitle: string; private: boolean };

/**
 * The database pages this device holds: a member's in `page`, a guest's in their own `guest_page` rows (M3 PR 6b),
 * which are always in the workspace section. A database's rows are in `page` for both.
 */
export const DATABASE_PAGES = `(SELECT id, workspace_id, title, scope, trashed_at, 0 AS guest FROM page WHERE kind = 'database'
  UNION ALL SELECT page_id, workspace_id, title, 'workspace', trashed_at, 1 FROM guest_page WHERE kind = 'database' AND page_id NOT IN (SELECT id FROM page))`;
export const DATABASE_SQL = `SELECT workspace_id AS workspaceId, title, scope, guest FROM ${DATABASE_PAGES} WHERE id = ?`;
/** The server's graph status of the formulas and rollups of some databases, which reaches guests only (M3 PR 6c). */
export const GRAPH_STATUS_SQL = `SELECT id, state, effective_version AS effectiveVersion, date_target AS dateTarget FROM formula_graph_status
  WHERE database_id IN (SELECT value FROM json_each(?))`;
/** A database's links, by edge id: the order formulas and rollups read them in (formula semantics, section 8). */
export const EDGES_SQL = `SELECT id, property_id AS propertyId, from_row AS fromRow, to_row AS toRow FROM relation_edge WHERE database_id = ? ORDER BY id`;
export const DEFINITIONS_SQL = `SELECT id, database_id AS databaseId, language_version AS languageVersion, source, rev, disabled, updated_by AS updatedBy, updated_at AS updatedAt
  FROM formula_definition WHERE database_id = ?`;
/** Live databases of a section, for a new relation's target. */
/** Live databases in a section, with their live properties' names: a relation's mirror needs a name free there. */
export const DATABASES_SQL = `SELECT id, title,
  (SELECT json_group_array(json_extract(p.property, '$.name')) FROM database_property p
    WHERE p.database_id = page.id AND json_extract(p.property, '$.deletedAt') IS NULL) AS names
  FROM ${DATABASE_PAGES} AS page WHERE workspace_id = ? AND scope = ? AND trashed_at IS NULL ORDER BY title, id`;
/** This person's lost formula edits on a database's properties, oldest first. */
export const CONFLICTS_SQL = `SELECT c.id AS id, c.property_id AS propertyId, c.source AS source, c.language_version AS languageVersion, c.base_rev AS baseRev, c.created_at AS createdAt
  FROM property_conflicts c JOIN database_property p ON p.id = c.property_id WHERE p.database_id = ? ORDER BY c.created_at, c.id`;
export const PROPERTIES_SQL = `SELECT position, property FROM database_property WHERE database_id = ? ORDER BY position, id`;
export const VIEWS_SQL = `SELECT position, view FROM database_view WHERE database_id = ? ORDER BY position, id`;
/** A database's live rows, in its manual order, through the `by_parent` index (see queries.ts's GONE). */
export const ROWS_SQL = `SELECT p.id AS id, p.title AS title, p.icon AS icon, p.sort_key AS sortKey, v.cells AS cells, v.unconverted AS unconverted
  FROM page p LEFT JOIN row_values v ON v.id = p.id
  WHERE p.workspace_id = ?1 AND p.parent_id = ?2 AND p.kind = 'row' AND p.trashed_at IS NULL
  ORDER BY p.sort_key, p.id`;
/** A live row in a live database, for opening it on its own. */
export const ROW_PAGE_SQL = `SELECT r.id AS id, r.parent_id AS parentId, r.title AS title, r.icon AS icon, r.sort_key AS sortKey, d.title AS databaseTitle, d.scope = 'private' AS private
  FROM page r JOIN ${DATABASE_PAGES} AS d ON d.id = r.parent_id AND d.trashed_at IS NULL
  WHERE r.id = ? AND r.kind = 'row' AND r.trashed_at IS NULL`;

const GRAPH_STATES: ReadonlySet<string> = new Set(["ok", "cycle", "depth", "deleted"]);
/** A status row as the evaluator takes it, or undefined for one this app can't read, which leaves its property calculating. */
export function graphStatusOf(row: { id: string; state: string | null; effectiveVersion: number | null; dateTarget: number | null }): [string, GraphStatus] | undefined {
  if (row.state === null || !GRAPH_STATES.has(row.state) || row.effectiveVersion === null || !Number.isSafeInteger(row.effectiveVersion) || row.effectiveVersion < 1) return undefined;
  return [row.id, { state: row.state as GraphStatus["state"], effectiveVersion: row.effectiveVersion, dateTarget: row.dateTarget === 1 }];
}

/** JSON from a text column, or `fallback` for null, bad JSON, or anything but an object. */
export function objectOf<T extends object>(text: unknown, fallback: T): T {
  if (typeof text !== "string") return fallback;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

/** A stored property or view, or undefined for one this app can't read (written by a newer one, say), which is left out. */
const parsed = <T,>(schema: { safeParse: (v: unknown) => { success: boolean; data?: T } }, text: unknown): T | undefined => {
  const result = schema.safeParse(objectOf(text, null as unknown as object));
  return result.success ? result.data : undefined;
};

/** A definition as the device holds it, or undefined for one this app can't read. */
function definitionOf(r: { id: string; databaseId: string; languageVersion: number | null; source: string | null; rev: number | null; disabled: number | boolean | null; updatedBy: string | null; updatedAt: string | null }): FormulaDefinition | undefined {
  const result = FormulaDefinition.safeParse({
    propertyId: r.id,
    databaseId: r.databaseId,
    languageVersion: r.languageVersion,
    source: r.source ?? "",
    rev: r.rev ?? 0,
    disabled: r.disabled === 1 || r.disabled === true,
    updatedBy: r.updatedBy,
    // A definition made on this device has no time until the server's copy syncs back: the server sets it, and refuses
    // a definition that carries one.
    updatedAt: r.updatedAt ?? new Date(0).toISOString(),
  });
  return result.success ? result.data : undefined;
}

export function readDatabases(getAll: GetAll) {
  /** A database's content, or null when the device doesn't hold it (yet, or any more). */
  const content = async (id: string): Promise<(DatabaseContent & { workspaceId: string; scope: string; guest: boolean }) | null> => {
    const [found] = await getAll<{ workspaceId: string; title: string | null; scope: string | null; guest: number | null }>(DATABASE_SQL, [id]);
    if (found === undefined) return null;
    const [props, rows, edges, definitions] = await Promise.all([
      getAll<{ position: string; property: string }>(PROPERTIES_SQL, [id]),
      getAll<{ id: string; title: string | null; icon: string | null; sortKey: string | null; cells: string | null; unconverted: string | null }>(ROWS_SQL, [found.workspaceId, id]),
      getAll<{ id: string; propertyId: string; fromRow: string; toRow: string }>(EDGES_SQL, [id]),
      getAll<Parameters<typeof definitionOf>[0]>(DEFINITIONS_SQL, [id]),
    ]);
    const links: Record<string, Record<string, Edge[]>> = {};
    for (const e of edges) ((links[e.fromRow] ??= {})[e.propertyId] ??= []).push({ id: e.id, to: e.toRow });
    return {
      id,
      title: found.title ?? "",
      workspaceId: found.workspaceId,
      scope: found.scope ?? "workspace",
      guest: found.guest === 1,
      properties: props.flatMap((r) => {
        const property = parsed<Property>(Property, r.property);
        return property === undefined ? [] : [{ property, position: r.position }];
      }),
      rows: rows.map((r) => ({
        id: r.id,
        title: r.title ?? "",
        icon: r.icon ?? null,
        sortKey: r.sortKey ?? "",
        cells: objectOf(r.cells, {}),
        unconverted: objectOf(r.unconverted, {}),
      })),
      edges: links,
      definitions: definitions.flatMap((r) => definitionOf(r) ?? []),
    };
  };
  return {
    /** The database, with every database its relations reach, or null when the device doesn't hold it. */
    database: async (id: string): Promise<DatabaseData | null> => {
      const [main, views, conflicts] = await Promise.all([
        content(id),
        getAll<{ position: string; view: string }>(VIEWS_SQL, [id]),
        getAll<{ id: string; propertyId: string; source: string | null; languageVersion: number | null; baseRev: number | null; createdAt: string | null }>(CONFLICTS_SQL, [id]),
      ]);
      if (main === null) return null;
      // Every database reachable through live relations, each read once: rollups may reach through several.
      const related: DatabaseContent[] = [];
      const seen = new Set([id]);
      const targets = (d: DatabaseContent) => d.properties.flatMap((p) => (p.property.type === "relation" && p.property.deletedAt === null ? [p.property.targetDatabaseId] : []));
      let next = [...new Set(targets(main))].filter((t) => !seen.has(t));
      while (next.length > 0) {
        for (const t of next) seen.add(t);
        const found = (await Promise.all(next.map(content))).filter((d) => d !== null);
        related.push(...found);
        next = [...new Set(found.flatMap(targets))].filter((t) => !seen.has(t));
      }
      const { guest, ...held } = main;
      const statuses = guest
        ? await getAll<{ id: string; state: string | null; effectiveVersion: number | null; dateTarget: number | null }>(GRAPH_STATUS_SQL, [JSON.stringify([id, ...related.map((d) => d.id)])])
        : [];
      return {
        ...held,
        ...(guest ? { guest: { graphStatus: new Map(statuses.flatMap((s) => { const entry = graphStatusOf(s); return entry === undefined ? [] : [entry]; })) } } : {}),
        views: views.flatMap((r) => {
          const view = parsed<View>(View, r.view);
          return view === undefined ? [] : [{ view, position: r.position }];
        }),
        related,
        conflicts: conflicts.map((c) => ({
          id: c.id,
          propertyId: c.propertyId,
          source: c.source ?? "",
          languageVersion: c.languageVersion ?? 1,
          baseRev: c.baseRev ?? 0,
          createdAt: c.createdAt ?? "",
        })),
      };
    },
    /** Databases a new relation from a database in `scope` may link to. */
    databases: async (workspaceId: string, scope: string): Promise<DatabaseChoice[]> =>
      (await getAll<{ id: string; title: string | null; names: string | null }>(DATABASES_SQL, [workspaceId, scope])).map((r) => ({
        id: r.id,
        title: r.title ?? "",
        propertyNames: (JSON.parse(r.names ?? "[]") as unknown[]).filter((n): n is string => typeof n === "string"),
      })),
    rowPage: async (id: string): Promise<RowPage | null> => {
      const [r] = await getAll<{ id: string; parentId: string; title: string | null; icon: string | null; sortKey: string | null; databaseTitle: string | null; private: number | boolean | null }>(
        ROW_PAGE_SQL,
        [id],
      );
      if (r === undefined) return null;
      return {
        id: r.id,
        parentId: r.parentId,
        title: r.title ?? "",
        icon: r.icon ?? null,
        sortKey: r.sortKey ?? "",
        trashedAt: null,
        kind: "row",
        databaseTitle: r.databaseTitle ?? "",
        private: r.private === 1 || r.private === true,
      };
    },
  };
}

/** Types a person picks for a new property, or changes one to, in this version: the ones whose cells they write. */
export const PICKABLE_TYPES = ["text", "number", "select", "multiSelect", "date", "checkbox", "person", "url"] as const satisfies readonly PropertyType[];
export type PickableType = (typeof PICKABLE_TYPES)[number];

/** A new property of `type`: what the type needs beyond the fields every property has. */
export function newProperty(id: string, name: string, type: PickableType): Property {
  const base = { id, name, version: 0, deletedAt: null };
  if (type === "number") return { ...base, type, format: "plain" };
  if (type === "select" || type === "multiSelect") return { ...base, type, options: [] };
  return { ...base, type };
}

/**
 * `property` as `type`, keeping what both share: a select's options go to a multi-select and back. The server
 * converts the cells (decision 0047), and keeps aside what doesn't convert.
 */
export function retyped(property: Property, type: PickableType): Property {
  const { id, name, version, deletedAt } = property;
  const fresh = newProperty(id, name, type);
  const options = "options" in property ? property.options : [];
  return { ...fresh, version: version + 1, deletedAt, ...("options" in fresh ? { options } : {}) } as Property;
}

/** An option's name can be this long. */
export const MAX_OPTION_NAME = 200;
/** Why `name`, trimmed, can't be an option's name, or null if it can. */
export function optionNameProblem(name: string, others: readonly string[]): string | null {
  if (name.trim() === "") return "An option needs a name.";
  if (name.trim().length > MAX_OPTION_NAME) return `An option's name can be at most ${MAX_OPTION_NAME} characters.`;
  if (others.includes(name.trim())) return "Another option has this name.";
  return null;
}

/** The first of "Property", "Property 2", … that no property of the database has. */
export function freeName(taken: readonly string[], base = "Property"): string {
  const names = new Set(taken);
  if (!names.has(base)) return base;
  for (let n = 2; ; n++) if (!names.has(`${base} ${n}`)) return `${base} ${n}`;
}

/** Why `name` can't be a property's name in this database, or null if it can. */
export function nameProblem(name: string, others: readonly string[]): string | null {
  if (name.trim() === "") return "A property needs a name.";
  if (name.length > MAX_PROPERTY_NAME_UNITS) return `A name can be at most ${MAX_PROPERTY_NAME_UNITS} characters.`;
  if (!isValidPropertyName(name)) return "A name can't start or end with a space, or hold line breaks or invisible characters.";
  if (others.includes(name)) return "Another property has this name.";
  return null;
}

export type DatabaseWrites = {
  /** A new database, untitled, last among its siblings, with one table view. Returns its id. */
  create: (workspaceId: string, parentId: string | null, section?: Section) => Promise<string>;
  /** A new, untitled row, last in the database's manual order, with `cells` (a board column's value, say). Returns its id. */
  addRow: (databaseId: string, cells?: Readonly<Record<string, unknown>>) => Promise<string>;
  /**
   * Sets cells of a row (null clears one); the write lists them, so the server applies those cells alone. `newOptions`
   * names options to add to a select first, in the same transaction, so a later edit can't land between the two: a
   * cell's value names each new option by its name, which becomes the option's id.
   */
  setCells: (rowId: string, cells: Readonly<Record<string, unknown>>, newOptions?: Readonly<Record<string, readonly string[]>>) => Promise<void>;
  /** A new property, last. Returns its id. */
  addProperty: (databaseId: string, name: string, type: PickableType) => Promise<string>;
  /**
   * A new relation to `targetDatabaseId`, last. With `backlink`, the target database gets a relation back, named so,
   * and the two name each other: the server then writes each link's mirror (decision 0047). Returns the new id.
   */
  addRelation: (databaseId: string, name: string, targetDatabaseId: string, backlink?: { name: string }) => Promise<string>;
  /** A new rollup over one of the database's relations, last. Returns its id. */
  addRollup: (databaseId: string, name: string, rollup: Pick<Extract<Property, { type: "rollup" }>, "relationPropertyId" | "targetPropertyId" | "aggregate">) => Promise<string>;
  /**
   * A new formula, last, with no source yet: its property and its definition at revision 0, in one transaction (the
   * server takes a definition only for a formula property). Returns its id.
   */
  addFormula: (databaseId: string, name: string) => Promise<string>;
  /**
   * Saves a formula's source, already checked (`toStored`). `baseRev` is the revision the person was shown: if someone
   * else's edit has reached the server since, theirs stays and this one is kept for its author as a conflict (write
   * contract, section 4). While this device's last edit from that same revision hasn't synced back, the edit continues
   * it (`afterOpId`), so a person's own quick edits never conflict with each other.
   */
  setFormula: (propertyId: string, source: string, languageVersion: number, baseRev: number) => Promise<void>;
  /** Forgets a lost formula edit, on this device and the server. */
  dismissConflict: (conflictId: string) => Promise<void>;
  /** Links a row to a row of the relation's target database. Linking rows already linked does nothing. */
  link: (rowId: string, relationPropertyId: string, toRowId: string) => Promise<void>;
  /** Removes a link; the server removes its mirror. */
  unlink: (edgeId: string) => Promise<void>;
  /**
   * Adds an option to a multi-select's cell, or takes it out, leaving the cell's others as the device holds them: two
   * choices made quickly both count. An option given by name is made first. Ids of options since removed are left out:
   * the server refuses a cell with one.
   */
  toggleOption: (rowId: string, propertyId: string, option: { id: string } | { name: string }, on: boolean) => Promise<void>;
  /**
   * Changes a property's definition: its name, type or options, deleting it (`deletedAt`) or restoring it. `change` is
   * given the property as the device holds it now, so quick changes build on each other; returning the same one writes
   * nothing. One the schema refuses is refused here: written, it would make the property unreadable.
   */
  editProperty: (propertyId: string, change: (property: Property) => Property) => Promise<void>;
  /** Swaps two properties' places. */
  swap: (a: string, b: string) => Promise<void>;
  /** A new view, last. Returns its id. */
  addView: (databaseId: string, view: Omit<View, "id" | "databaseId">) => Promise<string>;
  /**
   * Changes a view: its name, filters, sorts, grouping, hidden properties or widths, given it as the device holds it when
   * the change is written. Only the parts that differ are sent as changed (decision 0161); none, and nothing is written.
   */
  editView: (viewId: string, change: (view: View) => View) => Promise<void>;
  deleteView: (viewId: string) => Promise<void>;
  /**
   * Rows moved by hand: each placement is a row's new place in the manual order (views.ts's `placement`). `cells`
   * changes one row's values with them, in the same transaction, as a card dropped in another board column does.
   */
  moveRows: (placements: ReadonlyArray<{ id: string; sortKey: string }>, cells?: { rowId: string; cells: Readonly<Record<string, unknown>> }) => Promise<void>;
};

/** The value with each option name in `made` replaced by the id it was given. */
export function withOptions(value: unknown, made: ReadonlyMap<string, string>): unknown {
  if (typeof value === "string") return made.get(value) ?? value;
  if (Array.isArray(value)) return value.map((v) => (typeof v === "string" ? (made.get(v) ?? v) : v));
  return value;
}

export type DatabaseWriteOptions = MakerOptions & {
  /** A new property id: `p_` and at least 22 random characters, the shape the schema requires. */
  newPropertyId?: () => string;
};

export const randomPropertyId = (random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): string =>
  randomId("p", () => random(new Uint8Array(18)));

/** The metadata of an edit to cells or to a view: what it changed rides in it, since PowerSync's PATCH carries the whole object. */
export const cellMetadata = (opId: string, createdAt: number, props: readonly string[]): string => JSON.stringify({ opId, createdAt, props: [...props] });

export function databaseWrites(db: WriteDb, { userId, now = Date.now, newId = randomId, newPropertyId = randomPropertyId }: DatabaseWriteOptions): DatabaseWrites {
  const stamp = () => JSON.stringify({ opId: newId("o"), createdAt: now() });
  const databaseOf = async (tx: WriteTx, id: string) => {
    const [d] = await tx.getAll<{ workspaceId: string; scope: string | null }>(`SELECT workspace_id AS workspaceId, scope FROM ${DATABASE_PAGES} WHERE id = ?`, [id]);
    if (d === undefined) throw new Error("This database isn't on this device.");
    return d;
  };
  const propertyOf = async (tx: WriteTx, id: string): Promise<Property> => {
    const [row] = await tx.getAll<{ property: string }>("SELECT property FROM database_property WHERE id = ?", [id]);
    const property = row === undefined ? undefined : parsed<Property>(Property, row.property);
    if (property === undefined) throw new Error("This property isn't on this device.");
    return property;
  };
  const lastPosition = async (tx: WriteTx, table: "database_property" | "database_view", databaseId: string) => {
    const [last] = await tx.getAll<{ position: string }>(`SELECT position FROM ${table} WHERE database_id = ? ORDER BY position DESC LIMIT 1`, [databaseId]);
    return keyAfter(last?.position ?? null);
  };
  /** Records a formula's last edit from this device, for the next edit to continue (schema.ts, `formula_chain`). */
  const chain = async (tx: WriteTx, propertyId: string, opId: string, baseRev: number) => {
    const [held] = await tx.getAll<{ id: string }>("SELECT id FROM formula_chain WHERE id = ?", [propertyId]);
    if (held === undefined) await tx.execute("INSERT INTO formula_chain (id, op_id, base_rev) VALUES (?, ?, ?)", [propertyId, opId, baseRev]);
    else await tx.execute("UPDATE formula_chain SET op_id = ?, base_rev = ? WHERE id = ?", [opId, baseRev, propertyId]);
  };
  const insertProperty = async (tx: WriteTx, databaseId: string, property: Property) => {
    const database = await databaseOf(tx, databaseId);
    await tx.execute("INSERT INTO database_property (id, database_id, workspace_id, position, property, _metadata) VALUES (?, ?, ?, ?, ?, ?)", [
      property.id,
      databaseId,
      database.workspaceId,
      await lastPosition(tx, "database_property", databaseId),
      JSON.stringify(property),
      stamp(),
    ]);
  };
  const writeProperty = (tx: WriteTx, property: Property) =>
    tx.execute("UPDATE database_property SET property = ?, _metadata = ? WHERE id = ?", [JSON.stringify(property), stamp(), property.id]);
  /** Sets cells of a row in `tx`: see `DatabaseWrites.setCells`. */
  const writeCells = async (tx: WriteTx, rowId: string, given: Readonly<Record<string, unknown>>, newOptions: Readonly<Record<string, readonly string[]>> = {}) => {
    const props = Object.keys(given);
    if (props.length === 0) return;
    const changes: Record<string, unknown> = { ...given };
    for (const [propertyId, names] of Object.entries(newOptions)) {
      if (names.length === 0) continue;
      const property = await propertyOf(tx, propertyId);
      if (property.type !== "select" && property.type !== "multiSelect") throw new Error("Only a select has options.");
      // A name an option already has (made elsewhere meanwhile) is that option.
      const made = new Map(property.options.map((o) => [o.name, o.id]));
      const added = names.filter((n) => !made.has(n)).map((name) => ({ id: newId("opt"), name }));
      for (const o of added) made.set(o.name, o.id);
      if (added.length > 0) await writeProperty(tx, { ...property, version: property.version + 1, options: [...property.options, ...added] });
      if (propertyId in changes) changes[propertyId] = withOptions(changes[propertyId], made);
    }
    const [row] = await tx.getAll<{ databaseId: string; cells: string | null; unconverted: string | null }>(
      "SELECT database_id AS databaseId, cells, unconverted FROM row_values WHERE id = ?",
      [rowId],
    );
    const cells: Record<string, unknown> = { ...objectOf(row?.cells, {}) };
    for (const [p, value] of Object.entries(changes)) {
      if (value === null) delete cells[p];
      else cells[p] = value;
    }
    if (row === undefined) {
      // A row whose values the device doesn't hold, made where its values hadn't arrived: they're written whole.
      const [page] = await tx.getAll<{ databaseId: string; workspaceId: string }>("SELECT parent_id AS databaseId, workspace_id AS workspaceId FROM page WHERE id = ? AND kind = 'row'", [rowId]);
      if (page === undefined) throw new Error("This row isn't on this device.");
      await tx.execute("INSERT INTO row_values (id, database_id, workspace_id, cells, _metadata) VALUES (?, ?, ?, ?, ?)", [rowId, page.databaseId, page.workspaceId, JSON.stringify(cells), stamp()]);
      return;
    }
    // Writing a cell settles what a type change set aside for it, as the server does; the device shows it at once.
    const unconverted: Record<string, unknown> = { ...objectOf(row.unconverted, {}) };
    for (const p of props) delete unconverted[p];
    await tx.execute("UPDATE row_values SET cells = ?, unconverted = ?, _metadata = ? WHERE id = ?", [
      JSON.stringify(cells),
      JSON.stringify(unconverted),
      cellMetadata(newId("o"), now(), props),
      rowId,
    ]);
  };
  return {
    create: (workspaceId, parentId, section = "workspace") =>
      db.writeTransaction(async (tx) => {
        const id = newId("p");
        const scope: Section = (parentId === null ? undefined : await sectionOf(tx, parentId)) ?? section;
        await tx.execute("INSERT INTO page (id, workspace_id, parent_id, scope, kind, title, sort_key, created_by, _metadata) VALUES (?, ?, ?, ?, 'database', '', ?, ?, ?)", [
          id,
          workspaceId,
          parentId,
          scope,
          await lastKey(tx, "page", workspaceId, parentId),
          userId,
          stamp(),
        ]);
        // After the page, in the same transaction: the upload sends them in this order, and the server writes the page first.
        const viewId = newId("v");
        const view: View = { id: viewId, databaseId: id, name: "Table", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] };
        await tx.execute("INSERT INTO database_view (id, database_id, workspace_id, position, view, _metadata) VALUES (?, ?, ?, ?, ?, ?)", [
          viewId,
          id,
          workspaceId,
          keyAfter(null),
          JSON.stringify(view),
          stamp(),
        ]);
        return id;
      }),
    addRow: (databaseId, cells = {}) =>
      db.writeTransaction(async (tx) => {
        const database = await databaseOf(tx, databaseId);
        const id = newId("p");
        await tx.execute("INSERT INTO page (id, workspace_id, parent_id, scope, kind, title, sort_key, created_by, _metadata) VALUES (?, ?, ?, ?, 'row', '', ?, ?, ?)", [
          id,
          database.workspaceId,
          databaseId,
          database.scope === "private" ? "private" : "workspace",
          await lastKey(tx, "page", database.workspaceId, databaseId),
          userId,
          stamp(),
        ]);
        await tx.execute("INSERT INTO row_values (id, database_id, workspace_id, cells, _metadata) VALUES (?, ?, ?, ?, ?)", [id, databaseId, database.workspaceId, JSON.stringify(cells), stamp()]);
        return id;
      }),
    setCells: (rowId, given, newOptions = {}) => db.writeTransaction((tx) => writeCells(tx, rowId, given, newOptions)),
    addProperty: (databaseId, name, type) =>
      db.writeTransaction(async (tx) => {
        const database = await databaseOf(tx, databaseId);
        const id = newPropertyId();
        await tx.execute("INSERT INTO database_property (id, database_id, workspace_id, position, property, _metadata) VALUES (?, ?, ?, ?, ?, ?)", [
          id,
          databaseId,
          database.workspaceId,
          await lastPosition(tx, "database_property", databaseId),
          JSON.stringify(newProperty(id, name, type)),
          stamp(),
        ]);
        return id;
      }),
    addRelation: (databaseId, name, targetDatabaseId, backlink) =>
      db.writeTransaction(async (tx) => {
        const target = await databaseOf(tx, targetDatabaseId);
        const source = await databaseOf(tx, databaseId);
        if (target.workspaceId !== source.workspaceId || (target.scope ?? "workspace") !== (source.scope ?? "workspace")) throw new Error("A relation links databases in the same section.");
        const id = newPropertyId();
        const backId = backlink === undefined ? undefined : newPropertyId();
        const base = { version: 0, deletedAt: null, type: "relation" as const };
        await insertProperty(tx, databaseId, { ...base, id, name, targetDatabaseId, ...(backId === undefined ? {} : { backlinkPropertyId: backId }) });
        if (backId !== undefined) await insertProperty(tx, targetDatabaseId, { ...base, id: backId, name: backlink!.name, targetDatabaseId: databaseId, backlinkPropertyId: id });
        return id;
      }),
    addRollup: (databaseId, name, rollup) =>
      db.writeTransaction(async (tx) => {
        const relation = await propertyOf(tx, rollup.relationPropertyId);
        if (relation.type !== "relation") throw new Error("A rollup reads through a relation.");
        const id = newPropertyId();
        await insertProperty(tx, databaseId, { id, name, version: 0, deletedAt: null, type: "rollup", ...rollup });
        return id;
      }),
    addFormula: (databaseId, name) =>
      db.writeTransaction(async (tx) => {
        const id = newPropertyId();
        await insertProperty(tx, databaseId, { id, name, version: 0, deletedAt: null, type: "formula" });
        const opId = newId("o");
        // Only the columns the server takes: a PUT carries every column written, and rev must be 0 (decision 0046).
        await tx.execute("INSERT INTO formula_definition (id, database_id, language_version, source, rev, _metadata) VALUES (?, ?, 1, '', 0, ?)", [
          id,
          databaseId,
          JSON.stringify({ opId, createdAt: now() }),
        ]);
        await chain(tx, id, opId, 0);
        return id;
      }),
    setFormula: (propertyId, source, languageVersion, baseRev) =>
      db.writeTransaction(async (tx) => {
        const [def] = await tx.getAll<{ rev: number | null; source: string | null; languageVersion: number | null }>(
          "SELECT rev, source, language_version AS languageVersion FROM formula_definition WHERE id = ?",
          [propertyId],
        );
        // A formula whose definition hasn't arrived has nothing to change here, and a new one would be refused as
        // existing on the server: the editor waits for it.
        if (def === undefined) throw new Error("This formula's definition isn't on this device yet.");
        // The same source again would queue nothing (ignoreEmptyUpdates), so its opId must not join the chain: the next
        // edit would name an edit the server never saw, and be set aside.
        if ((def.source ?? "") === source && (def.languageVersion ?? 1) === languageVersion) return;
        const [last] = await tx.getAll<{ opId: string; baseRev: number }>("SELECT op_id AS opId, base_rev AS baseRev FROM formula_chain WHERE id = ?", [propertyId]);
        const opId = newId("o");
        // This device's last edit built on the same revision and its result hasn't come back: the device still holds
        // that revision. Continuing it applies after it; naming the revision alone would lose to it.
        const follows = last !== undefined && last.baseRev === baseRev && (def.rev ?? 0) === baseRev;
        const metadata = { opId, createdAt: now(), baseRev, ...(follows ? { afterOpId: last.opId } : {}) };
        await tx.execute("UPDATE formula_definition SET source = ?, language_version = ?, _metadata = ? WHERE id = ?", [source, languageVersion, JSON.stringify(metadata), propertyId]);
        await chain(tx, propertyId, opId, baseRev);
      }),
    dismissConflict: (conflictId) =>
      db.writeTransaction(async (tx) => void (await tx.execute("UPDATE property_conflicts SET _deleted = TRUE, _metadata = ? WHERE id = ?", [stamp(), conflictId]))),
    link: (rowId, relationPropertyId, toRowId) =>
      db.writeTransaction(async (tx) => {
        const relation = await propertyOf(tx, relationPropertyId);
        if (relation.type !== "relation" || relation.deletedAt !== null) throw new Error("This relation isn't on this device.");
        const [from] = await tx.getAll<{ databaseId: string }>("SELECT parent_id AS databaseId FROM page WHERE id = ? AND kind = 'row'", [rowId]);
        const [to] = await tx.getAll<{ databaseId: string }>("SELECT parent_id AS databaseId FROM page WHERE id = ? AND kind = 'row' AND trashed_at IS NULL", [toRowId]);
        if (from === undefined || to === undefined) throw new Error("This row isn't on this device.");
        if (to.databaseId !== relation.targetDatabaseId) throw new Error("The relation links to rows of another database.");
        const [linked] = await tx.getAll<{ id: string }>("SELECT id FROM relation_edge WHERE property_id = ? AND from_row = ? AND to_row = ?", [relationPropertyId, rowId, toRowId]);
        if (linked !== undefined) return;
        // The columns the server takes: the edge's workspace and section are its database's.
        await tx.execute("INSERT INTO relation_edge (id, database_id, property_id, from_row, to_row, _metadata) VALUES (?, ?, ?, ?, ?, ?)", [
          newId("e"),
          from.databaseId,
          relationPropertyId,
          rowId,
          toRowId,
          stamp(),
        ]);
      }),
    unlink: (edgeId) => db.writeTransaction(async (tx) => void (await tx.execute("UPDATE relation_edge SET _deleted = TRUE, _metadata = ? WHERE id = ?", [stamp(), edgeId]))),
    toggleOption: (rowId, propertyId, option, on) =>
      db.writeTransaction(async (tx) => {
        const property = await propertyOf(tx, propertyId);
        if (property.type !== "multiSelect") throw new Error("Only a multi-select holds several options.");
        const [row] = await tx.getAll<{ cells: string | null }>("SELECT cells FROM row_values WHERE id = ?", [rowId]);
        const held = objectOf<Record<string, unknown>>(row?.cells, {})[propertyId];
        const present = (Array.isArray(held) ? held : []).filter((id) => property.options.some((o) => o.id === id));
        const wanted = "id" in option ? option.id : (property.options.find((o) => o.name === option.name)?.id ?? option.name);
        const next = [...present.filter((id) => id !== wanted), ...(on ? [wanted] : [])];
        await writeCells(tx, rowId, { [propertyId]: next.length === 0 ? null : next }, on && "name" in option ? { [propertyId]: [option.name] } : {});
      }),
    editProperty: (propertyId, change) =>
      db.writeTransaction(async (tx) => {
        const property = await propertyOf(tx, propertyId);
        const changed = change(property);
        if (changed === property) return;
        const checked = Property.safeParse({ ...changed, id: property.id, version: property.version + 1 });
        if (!checked.success) throw new Error("This change doesn't fit the property.");
        await writeProperty(tx, checked.data);
      }),
    swap: (a, b) =>
      db.writeTransaction(async (tx) => {
        const rows = await tx.getAll<{ id: string; position: string }>("SELECT id, position FROM database_property WHERE id IN (?, ?)", [a, b]);
        const [first, second] = [rows.find((r) => r.id === a), rows.find((r) => r.id === b)];
        if (first === undefined || second === undefined || a === b) return;
        await tx.execute("UPDATE database_property SET position = ?, _metadata = ? WHERE id = ?", [second.position, stamp(), a]);
        await tx.execute("UPDATE database_property SET position = ?, _metadata = ? WHERE id = ?", [first.position, stamp(), b]);
      }),
    addView: (databaseId, given) =>
      db.writeTransaction(async (tx) => {
        const database = await databaseOf(tx, databaseId);
        const id = newId("v");
        const view: View = { ...given, id, databaseId };
        await tx.execute("INSERT INTO database_view (id, database_id, workspace_id, position, view, _metadata) VALUES (?, ?, ?, ?, ?, ?)", [
          id,
          databaseId,
          database.workspaceId,
          await lastPosition(tx, "database_view", databaseId),
          JSON.stringify(view),
          stamp(),
        ]);
        return id;
      }),
    editView: (viewId, change) =>
      db.writeTransaction(async (tx) => {
        const [found] = await tx.getAll<{ view: string }>("SELECT view FROM database_view WHERE id = ?", [viewId]);
        const view = found === undefined ? undefined : parsed<View>(View, found.view);
        if (view === undefined) throw new Error("This view isn't on this device.");
        const next = change(view);
        const parts = viewParts(view, next);
        if (parts.length === 0) return;
        await tx.execute("UPDATE database_view SET view = ?, _metadata = ? WHERE id = ?", [JSON.stringify(next), cellMetadata(newId("o"), now(), parts), viewId]);
      }),
    // A delete carries its opId in `_metadata`, like every write: one without would never be sent (upload.ts).
    deleteView: (viewId) => db.writeTransaction(async (tx) => void (await tx.execute("UPDATE database_view SET _deleted = TRUE, _metadata = ? WHERE id = ?", [stamp(), viewId]))),
    moveRows: (placements, cells) =>
      db.writeTransaction(async (tx) => {
        for (const p of placements) {
          const [row] = await tx.getAll<{ id: string }>("SELECT id FROM page WHERE id = ? AND kind = 'row'", [p.id]);
          if (row === undefined) throw new Error("This row isn't on this device.");
          await tx.execute("UPDATE page SET sort_key = ?, _metadata = ? WHERE id = ?", [p.sortKey, stamp(), p.id]);
        }
        if (cells !== undefined) await writeCells(tx, cells.rowId, cells.cells);
      }),
  };
}
