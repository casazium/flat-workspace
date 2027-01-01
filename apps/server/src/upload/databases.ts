import { createHash } from "node:crypto";
import { MAX_RELATIONS_PER_GUEST, pageAccess, type AccessView, type Page } from "@workspace/access";
import { validateStored, type PropertyContext } from "@workspace/formula";
import { Property, PropertyNameInput, TITLE_REF, View } from "@workspace/schema";
import { isViewPart, keepColumns, namedColumns, withViewParts } from "@workspace/schema/view-parts";
import type pg from "pg";
import { cellProblem, convertOne, isWritable, type Unconverted } from "@workspace/schema/cells";
import { formulaReferences } from "@workspace/schema/title";
import { Refusal } from "./changes.ts";
import { MAX_PROPS, type DatabaseTable, type Op } from "./parse.ts";
import { tooManyRelations } from "./store.ts";

/**
 * Writes to a database's tables (docs/design/m3-databases.md, "Writes"; formula-write-contract.md §3–5; M3 PR 2). The
 * upload applies page changes in memory, and writes them out before each operation here, so a database or row made
 * earlier in the same upload is in Postgres and in `view`. Each handler checks access against `view`, reads and
 * writes Postgres in the upload's transaction (in a savepoint apply.ts holds), and throws a Refusal to refuse.
 *
 * Who may write: anyone who can edit the database page, guests with an edit share on it included (M3 PR 6a). Anyone who
 * can't see the database is told it isn't there.
 */

/** M3 question 4's caps (2026-12-10). Rows are counted where they are made, as pages (apply.ts). */
export const MAX_ROWS = 50_000;
export const MAX_VIEWS = 50;
export { MAX_PROPS };

export type Outcome = { status: "applied" | "conflict" | "skipped:dependency"; rev?: number };
/** `earlier`: what this upload's operations before this one did, by op id; the ledger holds them only once it ends. */
export type Ctx = { db: pg.ClientBase; actor: string; installId: string; view: AccessView; earlier: ReadonlyMap<string, { status: string; rev: number | null }> };

const invalid = (message: string) => new Refusal("invalid", message);
const notFound = (what: string) => new Refusal("not_found", `${what} not found`);

/** Columns the server keeps; a device's PUT sends them back as it last saw them, so they're ignored. */
const DERIVED = new Set(["workspace_id", "scope", "owner_id", "owner_removed", "updated_at", "updated_by", "created_at"]);

function only(data: Record<string, unknown>, allowed: readonly string[]): void {
  for (const k of Object.keys(data)) if (!allowed.includes(k) && !DERIVED.has(k)) throw invalid(`column ${k} can't be written`);
}

/** A JSON column arrives from PowerSync as text; tests may send the object itself. */
function json(value: unknown, what: string): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw invalid(`${what} must be JSON`);
  }
}

function position(value: unknown): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 200 || !value.isWellFormed()) throw invalid("a position is 1 to 200 characters");
  return value;
}

/** The database page, if the writer can edit it: a database they can't see is one that doesn't exist. */
export function editableDatabase(view: AccessView, actor: string, id: unknown): Page {
  const page = typeof id === "string" ? view.page(id) : undefined;
  if (!page || page.kind !== "database" || pageAccess(view, actor, page.id) === "none") throw notFound(`database ${String(id)}`);
  if (pageAccess(view, actor, page.id) !== "edit") throw new Refusal("forbidden", "you can view this database but not edit it");
  if (page.trashedAt !== null) throw invalid("restore the database before changing it");
  return page;
}

/** A PUT's workspace, if it names one, must be its database's. */
function sameWorkspace(data: Record<string, unknown>, database: Page): void {
  if (data["workspace_id"] !== undefined && data["workspace_id"] !== database.workspaceId) throw invalid("a database's tables are in its workspace");
}

/** Is the id in use in this table, anywhere? Ids are made on devices, so a clash is refused, never merged. */
async function taken(db: pg.ClientBase, table: DatabaseTable, id: string): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM app.${table} WHERE id = $1`, [id])).rows.length > 0;
}

/** The database an existing row of `table` belongs to; not found if there is none. */
async function databaseOf(db: pg.ClientBase, table: DatabaseTable, id: string): Promise<string> {
  const { rows } = await db.query<{ database_id: string }>(`SELECT database_id FROM app.${table} WHERE id = $1`, [id]);
  if (rows[0] === undefined) throw notFound(`${table.replace("_", " ")} ${id}`);
  return rows[0].database_id;
}

export async function propertiesOf(db: pg.ClientBase, databaseId: string): Promise<Map<string, Property>> {
  const { rows } = await db.query<{ id: string; property: Property }>("SELECT id, property FROM app.database_property WHERE database_id = $1", [databaseId]);
  return new Map(rows.map((r) => [r.id, r.property]));
}

/** The workspace's current people, for person cells. */
const membersOf = (view: AccessView, workspaceId: string): Set<string> => new Set(view.members(workspaceId).filter((m) => !m.removed).map((m) => m.userId));

/** A property as written: well formed, a valid name, its own id, and a relation pointing at a database in its workspace. */
function parseProperty(view: AccessView, actor: string, raw: unknown, id: string, database: Page, current: Property | null = null): Property {
  const parsed = Property.safeParse(json(raw, "property"));
  if (!parsed.success) throw invalid(`not a property: ${parsed.error.issues[0]!.message}`);
  const p = parsed.data;
  if (p.id !== id) throw invalid("a property's id is its row's");
  if (!PropertyNameInput.safeParse(p.name).success) throw invalid("not a valid property name");
  // Deleting a relation, or changing a deleted one, doesn't look at its target again: its target may have been deleted for
  // good, or (before moves checked relations) be in another section, and a relation must always be deletable.
  const settled = p.type === "relation" && p.deletedAt !== null && current?.type === "relation" && current.targetDatabaseId === p.targetDatabaseId;
  if (p.type === "relation" && !settled) {
    const target = view.page(p.targetDatabaseId);
    if (!target || target.kind !== "database" || target.workspaceId !== database.workspaceId || pageAccess(view, actor, target.id) === "none") {
      throw notFound(`database ${p.targetDatabaseId}`);
    }
    // A link into a Private section from outside it would show its row ids to people who can't open them.
    if (target.scope !== database.scope || target.ownerId !== database.ownerId) throw invalid("a relation links databases in the same section");
  }
  return p;
}

/**
 * Refuses moving these databases (all that a page takes with it) into or out of a Private section while a relation
 * joins one of them to a database that would then be in another section. Relations are made only within a section
 * (parseProperty); a move that split one would leave its links naming rows on one side to people on the other. A move
 * that brings a relation's two sides together is allowed, as is one past a relation to a database deleted for good. A
 * deleted relation counts while something still holds its other side's rows: its links, kept for its restoring, or a
 * view's filter on it.
 */
export async function refuseRelationsAcross(db: pg.ClientBase, view: AccessView, actor: string, workspaceId: string, databaseIds: readonly string[], scope: Page["scope"]): Promise<void> {
  if (databaseIds.length === 0) return;
  const moving = new Set(databaseIds);
  const { rows } = await db.query<{ database_id: string; target: string | null }>(
    `SELECT p.database_id, p.property->>'targetDatabaseId' AS target FROM app.database_property p
      WHERE p.workspace_id = $1 AND p.property->>'type' = 'relation'
        AND (p.database_id = ANY($2) OR p.property->>'targetDatabaseId' = ANY($2))
        AND (p.property->>'deletedAt' IS NULL
          OR EXISTS (SELECT 1 FROM app.relation_edge e WHERE e.property_id = p.id)
          OR EXISTS (SELECT 1 FROM app.database_view v WHERE v.database_id = p.database_id AND v.view->'filters' @> jsonb_build_array(jsonb_build_object('propertyId', p.id))))`,
    [workspaceId, databaseIds],
  );
  const owner = scope === "private" ? actor : null;
  for (const r of rows) {
    const other = moving.has(r.database_id) ? r.target : r.database_id;
    if (other === null || moving.has(other)) continue;
    const page = view.page(other);
    if (page === undefined || (page.scope === scope && page.ownerId === owner)) continue;
    const named = pageAccess(view, actor, other) === "none" ? "a database outside it" : `"${page.title}"`;
    throw invalid(`what moves has a relation with ${named}: remove the relation and its links, or move that database with it, before moving it into or out of a Private section`);
  }
}

async function property(ctx: Ctx, op: Op): Promise<Outcome> {
  const { db, view, actor } = ctx;
  if (op.op === "DELETE") throw invalid("a property is deleted by setting its deletedAt, so it can be restored");
  if (op.op === "PUT") {
    only(op.data, ["database_id", "position", "property"]);
    const database = editableDatabase(view, actor, op.data["database_id"]);
    sameWorkspace(op.data, database);
    if (await taken(db, "database_property", op.id)) throw invalid(`property ${op.id} already exists`);
    const p = parseProperty(view, actor, op.data["property"], op.id, database);
    if (p.deletedAt !== null) throw invalid("a new property can't start deleted");
    const at = position(op.data["position"]);
    const live = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.database_property WHERE database_id = $1 AND property->>'deletedAt' IS NULL", [database.id]);
    if (live.rows[0]!.n >= MAX_PROPS) throw new Refusal("too_large", `a database has at most ${MAX_PROPS} properties`);
    await db.query("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ($1, $2, $3, $4, $5, $6)", [
      op.id,
      database.id,
      database.workspaceId,
      database.scope,
      at,
      JSON.stringify(p),
    ]);
    // The insert gave the relation to the guests who read both databases. A refusal here rolls it back.
    if (p.type === "relation") {
      const over = await db.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM app.guest_relation
          WHERE user_id IN (SELECT user_id FROM app.guest_relation WHERE property_id = $1)
          GROUP BY user_id HAVING count(*) > $2 ORDER BY n DESC LIMIT 1`,
        [op.id, MAX_RELATIONS_PER_GUEST],
      );
      if (over.rows[0] !== undefined) throw new Refusal("too_large", tooManyRelations(over.rows[0].n));
    }
    return { status: "applied" };
  }
  only(op.data, ["position", "property"]);
  const database = editableDatabase(view, actor, await databaseOf(db, "database_property", op.id));
  if ("property" in op.data) {
    const current = (await propertiesOf(db, database.id)).get(op.id)!;
    const next = parseProperty(view, actor, op.data["property"], op.id, database, current);
    if (current.type !== next.type && (!isWritable(current) || !isWritable(next))) throw invalid(`a ${current.type} property can't change type, nor become a ${next.type} one`);
    if (current.type === "relation" && next.type === "relation" && current.targetDatabaseId !== next.targetDatabaseId) throw invalid("a relation keeps its target database");
    if (current.deletedAt !== null && next.deletedAt === null) {
      const live = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.database_property WHERE database_id = $1 AND property->>'deletedAt' IS NULL", [database.id]);
      if (live.rows[0]!.n >= MAX_PROPS) throw new Refusal("too_large", `a database has at most ${MAX_PROPS} properties`);
    }
    await db.query("UPDATE app.database_property SET property = $2, updated_at = now() WHERE id = $1", [op.id, JSON.stringify(next)]);
    if (needsConversion(current, next)) await convertRows(db, view, database, current, next);
  }
  if ("position" in op.data) await db.query("UPDATE app.database_property SET position = $2, updated_at = now() WHERE id = $1", [op.id, position(op.data["position"])]);
  return { status: "applied" };
}

const sameOptions = (a: Property, b: Property): boolean =>
  !("options" in a) || !("options" in b) || JSON.stringify(a.options.map((o) => [o.id, o.name])) === JSON.stringify(b.options.map((o) => [o.id, o.name]));

/** A type change converts every row's cell; so does a select's options changing, since a value must be an option. */
const needsConversion = (current: Property, next: Property): boolean => isWritable(next) && (current.type !== next.type || !sameOptions(current, next));

/** What a row keeps of a value its property's type couldn't take: the value, and the property it was valid for. */

/**
 * Converts every row's cell of the property from `current` to `next`, in one statement (design, "Type changes"). A value
 * that doesn't convert moves to the row's `unconverted` map; one already there comes back if it converts now, so
 * changing the type back restores what the change set aside.
 */
async function convertRows(db: pg.ClientBase, view: AccessView, database: Page, current: Property, next: Property): Promise<void> {
  const id = current.id;
  const { rows } = await db.query<{ id: string; cell: unknown; kept: Unconverted | null }>(
    "SELECT id, cells->$2 AS cell, unconverted->$2 AS kept FROM app.row_values WHERE database_id = $1 AND (cells ? $2 OR unconverted ? $2)",
    [database.id, id],
  );
  const members = membersOf(view, database.workspaceId);
  const changes = rows.map((r) => {
    const plan = convertOne(current, next, r.cell ?? null, r.kept, members);
    return { id: r.id, cell: plan.cell === null ? {} : { [id]: plan.cell }, kept: plan.kept === null ? {} : { [id]: plan.kept } };
  });
  if (changes.length === 0) return;
  await db.query(
    `UPDATE app.row_values v SET cells = (v.cells - $1) || c.cell, unconverted = (v.unconverted - $1) || c.kept, updated_at = now()
     FROM jsonb_to_recordset($2) AS c(id text, cell jsonb, kept jsonb) WHERE v.id = c.id`,
    [id, JSON.stringify(changes)],
  );
}

/** A formula's source must be valid against the database's properties and its rows' names (M3 PR 5b), as the device checks it. */
function checkSource(databaseId: string, props: Map<string, Property>, languageVersion: unknown, source: unknown, previous: string): void {
  if (typeof source !== "string" || typeof languageVersion !== "number" || !Number.isInteger(languageVersion)) throw invalid("a formula needs a source and a language version");
  const context: PropertyContext = formulaReferences(databaseId, [...props.values()]);
  const result = validateStored({ languageVersion, source }, context, previous);
  if (!result.ok) throw invalid(`formula: ${result.errors[0]!.code}`);
}

type Definition = { id: string; workspace_id: string; database_id: string; source: string; language_version: number; rev: number };

/** Keeps a source that lost, for its author (§5). Its id is the write's, so a retried request doesn't add another. */
async function keepConflict(ctx: Ctx, op: Op, def: Definition, baseRev: number): Promise<void> {
  const source = typeof op.data["source"] === "string" ? op.data["source"] : def.source;
  const languageVersion = typeof op.data["language_version"] === "number" && Number.isInteger(op.data["language_version"]) ? op.data["language_version"] : def.language_version;
  await ctx.db.query(
    `INSERT INTO app.property_conflicts (id, workspace_id, property_id, author_id, source, language_version, base_rev)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
    [`${ctx.installId}:${op.opId}`, def.workspace_id, def.id, ctx.actor, source, languageVersion, baseRev],
  );
}

async function definition(ctx: Ctx, op: Op): Promise<Outcome> {
  const { db, view, actor } = ctx;
  if (op.op === "DELETE") throw invalid("a formula's definition goes with its property");
  if (op.op === "PUT") {
    // A PowerSync PUT carries every column the device wrote, rev included: the device sets 0 so its first edit has a
    // base. Any other value is the device claiming a revision only the server assigns.
    only(op.data, ["database_id", "language_version", "source", "rev"]);
    if ("rev" in op.data && op.data["rev"] !== 0) throw invalid("rev is assigned by the server");
    const database = editableDatabase(view, actor, op.data["database_id"]);
    sameWorkspace(op.data, database);
    if (await taken(db, "formula_definition", op.id)) throw invalid(`the definition of ${op.id} already exists`);
    const props = await propertiesOf(db, database.id);
    if (props.get(op.id)?.type !== "formula") throw notFound(`formula property ${op.id}`);
    const source = op.data["source"] ?? "";
    const languageVersion = op.data["language_version"] ?? 1;
    checkSource(database.id, props, languageVersion, source, "");
    await db.query(
      `INSERT INTO app.formula_definition (id, database_id, workspace_id, scope, language_version, source, rev, updated_by) VALUES ($1, $2, $3, $4, $5, $6, 0, $7)`,
      [op.id, database.id, database.workspaceId, database.scope, languageVersion, source, actor],
    );
    return { status: "applied", rev: 0 };
  }
  only(op.data, ["language_version", "source"]);
  if (op.baseRev === undefined && op.afterOpId === undefined) throw invalid("a formula edit names the revision it builds on: baseRev or afterOpId");
  const database = editableDatabase(view, actor, await databaseOf(db, "formula_definition", op.id));
  const def = (
    await db.query<Definition>("SELECT id, workspace_id, database_id, source, language_version, rev FROM app.formula_definition WHERE id = $1 FOR UPDATE", [op.id])
  ).rows[0]!;
  // Dependency: the device's previous write to this definition must have applied (§4). If it didn't, this source
  // builds on one the server doesn't have: kept for its author like a conflict, not applied.
  let chainRev: number | undefined;
  if (op.afterOpId !== undefined) {
    const p =
      ctx.earlier.get(op.afterOpId) ??
      (await db.query<{ status: string; rev: number | null }>("SELECT status, rev FROM app.write_ledger WHERE user_id = $1 AND install_id = $2 AND op_id = $3", [actor, ctx.installId, op.afterOpId]))
        .rows[0];
    if (!p || p.status !== "applied" || p.rev === null) {
      await keepConflict(ctx, op, def, op.baseRev ?? def.rev);
      return { status: "skipped:dependency", rev: def.rev };
    }
    chainRev = p.rev;
  }
  // Revision: accepted at the base the device saw, or continuing its own chain unbroken by anyone else's write.
  if (def.rev !== op.baseRev && def.rev !== chainRev) {
    await keepConflict(ctx, op, def, op.baseRev ?? chainRev!);
    return { status: "conflict", rev: def.rev };
  }
  const props = await propertiesOf(db, database.id);
  const source = "source" in op.data ? op.data["source"] : def.source;
  const languageVersion = "language_version" in op.data ? op.data["language_version"] : def.language_version;
  checkSource(database.id, props, languageVersion, source, def.source);
  const rev = def.rev + 1;
  await db.query("UPDATE app.formula_definition SET source = $2, language_version = $3, rev = $4, updated_by = $5, updated_at = now() WHERE id = $1", [
    op.id,
    source,
    languageVersion,
    rev,
    actor,
  ]);
  return { status: "applied", rev };
}

/** A view as written: its own id and database, naming only that database's properties, a board grouped by a select. */
function parseView(raw: unknown, id: string, database: Page, props: Map<string, Property>): View {
  const parsed = View.safeParse(json(raw, "view"));
  if (!parsed.success) throw invalid(`not a view: ${parsed.error.issues[0]!.message}`);
  const v = parsed.data;
  if (v.id !== id || v.databaseId !== database.id) throw invalid("a view's id and database are its row's");
  // A filter or sort on `title` is on the row's name, which every database has.
  const named = [
    ...v.filters.map((f) => f.propertyId),
    ...v.sorts.map((s) => s.propertyId),
    ...(v.groupByPropertyId === undefined ? [] : [v.groupByPropertyId]),
    ...v.hiddenPropertyIds,
    ...namedColumns(v),
  ].filter((p) => p !== TITLE_REF);
  for (const p of named) if (!props.has(p)) throw invalid(`the view names property ${p}, which this database doesn't have`);
  if (v.type === "board" && props.get(v.groupByPropertyId!)?.type !== "select") throw invalid("a board groups by a select property");
  return v;
}

/**
 * A view as this write leaves it: only the parts it names changed (decision 0161). An app from before that sends the view
 * whole, without widths or totals (0172), which it doesn't know of: those stay.
 */
async function changedView(db: pg.ClientBase, op: Op, database: Page): Promise<View> {
  const { rows } = await db.query<{ view: View }>("SELECT view FROM app.database_view WHERE id = $1", [op.id]);
  const current = rows[0]!.view;
  const props = await propertiesOf(db, database.id);
  if (op.props === undefined) {
    return keepColumns(parseView(op.data["view"], op.id, database, props), current);
  }
  const unknown = op.props.find((p) => !isViewPart(p));
  if (unknown !== undefined) throw invalid(`a view has no ${unknown}`);
  const given = json(op.data["view"], "view") as Partial<View> | null;
  if (given === null || typeof given !== "object" || Array.isArray(given)) throw invalid("not a view");
  if (given.id !== op.id || given.databaseId !== database.id) throw invalid("a view's id and database are its row's");
  for (const field of ["columnWidths", "columnTotals"] as const) {
    if (given[field] !== undefined && (typeof given[field] !== "object" || given[field] === null)) throw invalid("not a view: widths and totals are by column");
  }
  return parseView(JSON.stringify(withViewParts(current, given, op.props)), op.id, database, props);
}

async function view(ctx: Ctx, op: Op): Promise<Outcome> {
  const { db, actor } = ctx;
  if (op.op === "DELETE") {
    editableDatabase(ctx.view, actor, await databaseOf(db, "database_view", op.id));
    await db.query("DELETE FROM app.database_view WHERE id = $1", [op.id]);
    return { status: "applied" };
  }
  if (op.op === "PUT") {
    only(op.data, ["database_id", "position", "view"]);
    const database = editableDatabase(ctx.view, actor, op.data["database_id"]);
    sameWorkspace(op.data, database);
    if (await taken(db, "database_view", op.id)) throw invalid(`view ${op.id} already exists`);
    const v = parseView(op.data["view"], op.id, database, await propertiesOf(db, database.id));
    const at = position(op.data["position"]);
    const count = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM app.database_view WHERE database_id = $1", [database.id]);
    if (count.rows[0]!.n >= MAX_VIEWS) throw new Refusal("too_large", `a database has at most ${MAX_VIEWS} views`);
    await db.query("INSERT INTO app.database_view (id, database_id, workspace_id, scope, position, view) VALUES ($1, $2, $3, $4, $5, $6)", [
      op.id,
      database.id,
      database.workspaceId,
      database.scope,
      at,
      JSON.stringify(v),
    ]);
    return { status: "applied" };
  }
  only(op.data, ["position", "view"]);
  if (op.props !== undefined && !("view" in op.data)) throw invalid("a change to a view's parts sends the view");
  const database = editableDatabase(ctx.view, actor, await databaseOf(db, "database_view", op.id));
  if ("view" in op.data) {
    const v = await changedView(db, op, database);
    await db.query("UPDATE app.database_view SET view = $2, updated_at = now() WHERE id = $1", [op.id, JSON.stringify(v)]);
  }
  if ("position" in op.data) await db.query("UPDATE app.database_view SET position = $2, updated_at = now() WHERE id = $1", [op.id, position(op.data["position"])]);
  return { status: "applied" };
}

/** The row page, if the writer can edit its database, and the row is in the database the write names. */
function editableRow(view: AccessView, actor: string, rowId: string, databaseId?: unknown): { row: Page; database: Page } {
  const row = view.page(rowId);
  if (!row || row.kind !== "row" || pageAccess(view, actor, row.id) === "none") throw notFound(`row ${rowId}`);
  if (databaseId !== undefined && databaseId !== row.parentId) throw invalid("a row's values are in its own database");
  const database = editableDatabase(view, actor, row.parentId);
  if (row.trashedAt !== null) throw invalid("restore the row before changing it");
  return { row, database };
}

function cellsOf(value: unknown): Record<string, unknown> {
  const cells = json(value ?? {}, "cells");
  if (typeof cells !== "object" || cells === null || Array.isArray(cells)) throw invalid("cells must be an object");
  return cells as Record<string, unknown>;
}

async function rowValues(ctx: Ctx, op: Op): Promise<Outcome> {
  const { db, view, actor } = ctx;
  if (op.op === "DELETE") {
    editableRow(view, actor, op.id);
    throw invalid("a row's values go with its page: trash or delete the row");
  }
  if (op.op === "PUT") {
    // `unconverted` is the server's: a device's PUT sends back what it last saw.
    only(op.data, ["database_id", "cells", "unconverted"]);
    const { database } = editableRow(view, actor, op.id, op.data["database_id"]);
    if (await taken(db, "row_values", op.id)) throw invalid(`row ${op.id} already has values`);
    const cells = cellsOf(op.data["cells"]);
    const props = await propertiesOf(db, database.id);
    const members = membersOf(view, database.workspaceId);
    for (const [id, value] of Object.entries(cells)) {
      const problem = cellProblem(props.get(id), value, members);
      if (problem !== null) throw invalid(problem);
    }
    const set = Object.fromEntries(Object.entries(cells).filter(([, v]) => v !== null));
    await db.query("INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) VALUES ($1, $2, $3, $4, $5)", [
      op.id,
      database.id,
      database.workspaceId,
      database.scope,
      JSON.stringify(set),
    ]);
    return { status: "applied" };
  }
  only(op.data, ["cells", "unconverted"]);
  // The whole object arrives; only the cells this write changed are applied, each last writer winning (decision 0046).
  if (op.props === undefined) throw invalid("a cell edit lists the properties it changed");
  if (!("cells" in op.data)) throw invalid("a cell edit sends the row's cells");
  const { database } = editableRow(view, actor, op.id);
  await databaseOf(db, "row_values", op.id);
  const cells = cellsOf(op.data["cells"]);
  const props = await propertiesOf(db, database.id);
  const members = membersOf(view, database.workspaceId);
  const set: Record<string, unknown> = {};
  const clear: string[] = [];
  for (const id of op.props) {
    const value = cells[id] ?? null;
    const problem = cellProblem(props.get(id), value, members);
    if (problem !== null) throw invalid(problem);
    if (value === null) clear.push(id);
    else set[id] = value;
  }
  // Writing a cell settles any value a type change set aside for it.
  await db.query("UPDATE app.row_values SET cells = (cells - $2::text[]) || $3::jsonb, unconverted = unconverted - $4::text[], updated_at = now() WHERE id = $1", [
    op.id,
    clear,
    JSON.stringify(set),
    op.props,
  ]);
  return { status: "applied" };
}

/** The mirror of edge `id`: its own id, made from the edge's, so a retry or the other side finds the same one. */
export const mirrorId = (id: string): string => `m_${createHash("sha256").update(id).digest("hex").slice(0, 40)}`;

async function relationProperty(db: pg.ClientBase, id: unknown): Promise<Extract<Property, { type: "relation" }> & { databaseId: string }> {
  const { rows } = await db.query<{ database_id: string; property: Property }>("SELECT database_id, property FROM app.database_property WHERE id = $1", [id]);
  const r = rows[0];
  if (r === undefined || r.property.type !== "relation" || r.property.deletedAt !== null) throw notFound(`relation property ${String(id)}`);
  return { ...r.property, databaseId: r.database_id };
}

/**
 * The property that mirrors `p` on its target database, if it is a live relation back to `p`'s database. A two-way
 * relation is two properties naming each other; until both exist, edges go one way.
 */
async function backlink(db: pg.ClientBase, p: Extract<Property, { type: "relation" }> & { databaseId: string }): Promise<string | undefined> {
  if (p.backlinkPropertyId === undefined) return undefined;
  const { rows } = await db.query<{ database_id: string; property: Property }>("SELECT database_id, property FROM app.database_property WHERE id = $1", [p.backlinkPropertyId]);
  const b = rows[0];
  if (b === undefined || b.database_id !== p.targetDatabaseId || b.property.type !== "relation" || b.property.deletedAt !== null) return undefined;
  return b.property.targetDatabaseId === p.databaseId ? b.property.id : undefined;
}

async function edge(ctx: Ctx, op: Op): Promise<Outcome> {
  const { db, view, actor } = ctx;
  if (op.op === "PATCH") throw invalid("an edge is added or removed, never changed");
  if (op.op === "DELETE") {
    const { rows } = await db.query<{ database_id: string; property_id: string; from_row: string; to_row: string }>(
      "SELECT database_id, property_id, from_row, to_row FROM app.relation_edge WHERE id = $1",
      [op.id],
    );
    const e = rows[0];
    if (e === undefined) throw notFound(`edge ${op.id}`);
    editableRow(view, actor, e.from_row);
    // A link to a row the writer can't see is one they were never sent (a guest's streams leave it out): it isn't there.
    if (pageAccess(view, actor, e.to_row) === "none") throw notFound(`edge ${op.id}`);
    await db.query("DELETE FROM app.relation_edge WHERE id = $1", [op.id]);
    const p = await relationProperty(db, e.property_id).catch(() => undefined);
    const back = p === undefined ? undefined : await backlink(db, p);
    if (back !== undefined) await db.query("DELETE FROM app.relation_edge WHERE property_id = $1 AND from_row = $2 AND to_row = $3", [back, e.to_row, e.from_row]);
    return { status: "applied" };
  }
  only(op.data, ["database_id", "property_id", "from_row", "to_row"]);
  if (typeof op.data["from_row"] !== "string" || typeof op.data["to_row"] !== "string") throw invalid("an edge joins two rows");
  const p = await relationProperty(db, op.data["property_id"]);
  const { database } = editableRow(view, actor, op.data["from_row"], op.data["database_id"] ?? p.databaseId);
  if (database.id !== p.databaseId) throw invalid("an edge's property is its first row's database's");
  sameWorkspace(op.data, database);
  const to = view.page(op.data["to_row"]);
  if (!to || to.kind !== "row" || pageAccess(view, actor, to.id) === "none") throw notFound(`row ${op.data["to_row"]}`);
  if (to.parentId !== p.targetDatabaseId) throw invalid("the relation links to rows of another database");
  // As a relation is made: only within a section.
  if (to.scope !== database.scope || to.ownerId !== database.ownerId) throw invalid("a relation links rows in the same section");
  if (to.trashedAt !== null) throw invalid("the row it links to is in the trash");
  if (await taken(db, "relation_edge", op.id)) throw invalid(`edge ${op.id} already exists`);
  const made = await db.query(
    `INSERT INTO app.relation_edge (id, database_id, workspace_id, scope, property_id, from_row, to_row) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (property_id, from_row, to_row) DO NOTHING`,
    [op.id, database.id, database.workspaceId, database.scope, p.id, op.data["from_row"], to.id],
  );
  if (made.rowCount === 0) throw invalid("these rows are already linked");
  const back = await backlink(db, p);
  if (back !== undefined) {
    await db.query(
      `INSERT INTO app.relation_edge (id, database_id, workspace_id, scope, property_id, from_row, to_row) VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT DO NOTHING`,
      [mirrorId(op.id), p.targetDatabaseId, database.workspaceId, database.scope, back, to.id, op.data["from_row"]],
    );
  }
  return { status: "applied" };
}

/** A conflict kept for its author, who may dismiss it; nobody else knows it exists. */
async function conflict(ctx: Ctx, op: Op): Promise<Outcome> {
  if (op.op !== "DELETE") throw invalid("conflicts are kept by the server; their author may dismiss them");
  const gone = await ctx.db.query("DELETE FROM app.property_conflicts WHERE id = $1 AND author_id = $2", [op.id, ctx.actor]);
  if (gone.rowCount === 0) throw notFound(`conflict ${op.id}`);
  return { status: "applied" };
}

const HANDLERS: Record<DatabaseTable, (ctx: Ctx, op: Op) => Promise<Outcome>> = {
  database_property: property,
  formula_definition: definition,
  database_view: view,
  row_values: rowValues,
  relation_edge: edge,
  property_conflicts: conflict,
};

/** Applies one operation on a database table, or throws a Refusal. The caller holds a savepoint around it. */
export const applyDatabaseOp = (ctx: Ctx, op: Op & { table: DatabaseTable }): Promise<Outcome> => HANDLERS[op.table](ctx, op);

/** The ids an upload's database operations name, for its scope: pages (databases and rows) and rows of each table. */
export function databaseNames(op: Op): { pages: string[]; rows: Array<[DatabaseTable, string]> } {
  const pages: string[] = [];
  for (const k of ["database_id", "from_row", "to_row"]) if (typeof op.data[k] === "string") pages.push(op.data[k]);
  if (op.table === "row_values") pages.push(op.id);
  if (op.table === "relation_edge" && typeof op.data["property_id"] === "string") return { pages, rows: [["database_property", op.data["property_id"]], ["relation_edge", op.id]] };
  return { pages, rows: [[op.table as DatabaseTable, op.id]] };
}
