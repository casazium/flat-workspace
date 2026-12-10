import { validateStored, type PropertyContext } from "@workspace/formula";
import { Property } from "@workspace/schema";
import type pg from "pg";
import { MAX_AGE_MS, MAX_SKEW_MS } from "../m2/apply.ts";
import type { DbOp, Upload } from "./ops.ts";
import { MAX_PROPS } from "./ops.ts";

/**
 * The write endpoint's core for databases (formula-write-contract.md §3–5; docs/design/m3-databases.md, "Writes").
 * One transaction per request, the workspaces' access locks taken up front in sorted order; per operation: ledger,
 * clock and expiry, then in a savepoint: existence and permission, dependency, revision, validation, apply.
 */
export type Status = "applied" | "duplicate" | "conflict" | "expired" | "skipped:dependency" | `rejected:${Code}`;
export type Code = "not_found" | "invalid" | "limit" | "clock" | "payload_mismatch";
export type Result = { opId: string; status: Status; rev?: number; originalStatus?: Status };

export { MAX_AGE_MS, MAX_SKEW_MS };
/** Question 4's caps (2026-12-10). PR 1's measurement may lower the row cap. */
export const MAX_ROWS = 50_000;
export { MAX_PROPS };
export const MAX_TEXT = 10_000;

export class Rejection extends Error {
  override name = "Rejection";
  readonly code: Code;
  constructor(code: Code, message: string = code) {
    super(message);
    this.code = code;
  }
}

/** The outcome of one operation, before it is written to the ledger. */
type Outcome = { status: Status; rev?: number };
type Ctx = { tx: pg.PoolClient; userId: string; installId: string; now: number };
type DatabasePage = { id: string; workspace_id: string; scope: "workspace" | "private"; owner_id: string | null };

async function databasePage(tx: pg.PoolClient, id: unknown): Promise<DatabasePage | undefined> {
  if (typeof id !== "string") return undefined;
  const { rows } = await tx.query<DatabasePage>("SELECT id, workspace_id, scope, owner_id FROM page WHERE id = $1 AND trashed_at IS NULL", [id]);
  return rows[0];
}

/**
 * Members and above may change a workspace database; only its owner may change a Private one. Guests on shared
 * databases arrive with PR 6. Anything else is "not found", so a refusal reveals nothing.
 */
async function mayEdit({ tx, userId }: Ctx, db: DatabasePage | undefined): Promise<DatabasePage> {
  if (!db) throw new Rejection("not_found");
  const { rows } = await tx.query<{ role: string }>("SELECT role FROM member WHERE user_id = $1 AND workspace_id = $2", [userId, db.workspace_id]);
  const role = rows[0]?.role;
  if (role === undefined || role === "guest") throw new Rejection("not_found");
  if (db.scope === "private" && db.owner_id !== userId) throw new Rejection("not_found");
  return db;
}

async function properties(tx: pg.PoolClient, databaseId: string): Promise<Map<string, Property>> {
  const { rows } = await tx.query<{ id: string; property: string }>("SELECT id, property FROM database_property WHERE database_id = $1", [databaseId]);
  return new Map(rows.map((r) => [r.id, Property.parse(JSON.parse(r.property))]));
}

const only = (data: Record<string, unknown>, allowed: readonly string[]): void => {
  for (const k of Object.keys(data)) if (!allowed.includes(k)) throw new Rejection("invalid", `column ${k} isn't writable`);
};

/** A JSON column arrives from PowerSync as text; tests may send the object itself. */
function json(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Rejection("invalid", "not JSON");
  }
}

function cellsOf(value: unknown): Record<string, unknown> {
  const cells = json(value ?? {});
  if (typeof cells !== "object" || cells === null || Array.isArray(cells)) throw new Rejection("invalid", "cells must be an object");
  return cells as Record<string, unknown>;
}

const DATE = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2}))?$/;

/** Check one cell against its property's type and options. null clears a cell of any writable type. */
export function checkCell(property: Property | undefined, value: unknown, members: ReadonlySet<string>): void {
  if (!property || property.deletedAt !== null) throw new Rejection("invalid", "no such property");
  if (property.type === "formula" || property.type === "rollup" || property.type === "relation") {
    // Formula and rollup results are computed; relations are edges (PR 2), not cells.
    throw new Rejection("invalid", `${property.type} cells aren't written directly`);
  }
  if (value === null) return;
  const bad = (why: string) => new Rejection("invalid", `${property.name}: ${why}`);
  switch (property.type) {
    case "text":
      if (typeof value !== "string" || value.length > MAX_TEXT) throw bad("text expected");
      return;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) throw bad("a finite number expected");
      return;
    case "checkbox":
      if (typeof value !== "boolean") throw bad("true or false expected");
      return;
    case "date":
      if (typeof value !== "string" || !DATE.test(value) || Number.isNaN(Date.parse(value))) throw bad("a date expected");
      return;
    case "url": {
      let url: URL | undefined;
      try {
        url = typeof value === "string" && value.length <= 2_000 ? new URL(value) : undefined;
      } catch {
        url = undefined;
      }
      if (!url || (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "mailto:")) throw bad("a web address expected");
      return;
    }
    case "person":
      if (typeof value !== "string" || !members.has(value)) throw bad("a person in this workspace expected");
      return;
    case "select":
      if (typeof value !== "string" || !property.options.some((o) => o.id === value)) throw bad("one of its options expected");
      return;
    case "multiSelect": {
      const ids = new Set(property.options.map((o) => o.id));
      if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !ids.has(v)) || new Set(value).size !== value.length) {
        throw bad("distinct options expected");
      }
      return;
    }
  }
}

async function membersOf(tx: pg.PoolClient, workspaceId: string): Promise<Set<string>> {
  const { rows } = await tx.query<{ user_id: string }>("SELECT user_id FROM member WHERE workspace_id = $1", [workspaceId]);
  return new Set(rows.map((r) => r.user_id));
}

/** Is the id in use? A formula's definition shares its property's id, so creating one looks past that property. */
async function idTaken(tx: pg.PoolClient, table: DbOp["table"], id: string): Promise<boolean> {
  const { rows } = await tx.query(
    `SELECT 1 FROM database_property WHERE id = $1 AND $2 <> 'formula_definition' UNION ALL SELECT 1 FROM formula_definition WHERE id = $1
     UNION ALL SELECT 1 FROM row_values WHERE id = $1 UNION ALL SELECT 1 FROM page WHERE id = $1 LIMIT 1`,
    [id, table],
  );
  return rows.length > 0;
}

/** The database an existing row of `table` belongs to, if any. */
async function databaseOf(tx: pg.PoolClient, table: DbOp["table"], id: string): Promise<string | undefined> {
  const { rows } = await tx.query<{ database_id: string }>(`SELECT database_id FROM ${table} WHERE id = $1`, [id]);
  return rows[0]?.database_id;
}

/** A new row of any table names its workspace and database, which must agree with each other. */
async function newIn(ctx: Ctx, op: DbOp): Promise<DatabasePage> {
  if (await idTaken(ctx.tx, op.table, op.id)) throw new Rejection("not_found", "id exists");
  const db = await mayEdit(ctx, await databasePage(ctx.tx, op.data["database_id"]));
  if (op.data["workspace_id"] !== db.workspace_id) throw new Rejection("not_found");
  return db;
}

async function property(ctx: Ctx, op: DbOp): Promise<Outcome> {
  const { tx } = ctx;
  if (op.op === "DELETE") throw new Rejection("invalid", "properties are deleted softly, by setting deletedAt");
  if (op.op === "PUT") {
    only(op.data, ["workspace_id", "database_id", "position", "property"]);
    const db = await newIn(ctx, op);
    const parsed = Property.safeParse(json(op.data["property"]));
    if (!parsed.success || parsed.data.id !== op.id) throw new Rejection("invalid", "not a property");
    if (typeof op.data["position"] !== "string" || op.data["position"].length > 200) throw new Rejection("invalid");
    const { rows } = await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM database_property WHERE database_id = $1", [db.id]);
    if (rows[0]!.n >= MAX_PROPS) throw new Rejection("limit", `at most ${MAX_PROPS} properties`);
    await tx.query("INSERT INTO database_property (id, workspace_id, database_id, position, property) VALUES ($1, $2, $3, $4, $5)", [
      op.id,
      db.workspace_id,
      db.id,
      op.data["position"],
      JSON.stringify(parsed.data),
    ]);
    return { status: "applied" };
  }
  only(op.data, ["position", "property"]);
  const db = await mayEdit(ctx, await databasePage(tx, await databaseOf(tx, "database_property", op.id)));
  const current = (await properties(tx, db.id)).get(op.id)!;
  if ("property" in op.data) {
    const parsed = Property.safeParse(json(op.data["property"]));
    if (!parsed.success || parsed.data.id !== op.id) throw new Rejection("invalid", "not a property");
    // Changing a type converts every row's values: PR 2.
    if (parsed.data.type !== current.type) throw new Rejection("invalid", "type changes arrive with PR 2");
    await tx.query("UPDATE database_property SET property = $2, updated_at = now() WHERE id = $1", [op.id, JSON.stringify(parsed.data)]);
  }
  if ("position" in op.data) {
    if (typeof op.data["position"] !== "string" || op.data["position"].length > 200) throw new Rejection("invalid");
    await tx.query("UPDATE database_property SET position = $2, updated_at = now() WHERE id = $1", [op.id, op.data["position"]]);
  }
  return { status: "applied" };
}

function checkSource(props: Map<string, Property>, languageVersion: unknown, source: unknown, previous: string): void {
  if (typeof source !== "string" || !Number.isInteger(languageVersion)) throw new Rejection("invalid", "a formula needs a source and a language version");
  const context: PropertyContext = [...props.values()].map((p) => ({ id: p.id, name: p.name, state: p.deletedAt === null ? "live" : "deleted" }));
  const result = validateStored({ languageVersion: languageVersion as number, source }, context, previous);
  if (!result.ok) throw new Rejection("invalid", `formula: ${result.errors[0]!.code}`);
}

type Definition = { id: string; workspace_id: string; database_id: string; source: string; language_version: number; rev: number };

/** Keep a source that lost, for its author (§5). Its id is the write's, so a retried request doesn't add another. */
async function keepConflict(ctx: Ctx, op: DbOp, def: Definition, baseRev: number): Promise<void> {
  const source = typeof op.data["source"] === "string" ? op.data["source"] : def.source;
  const languageVersion = Number.isInteger(op.data["language_version"]) ? (op.data["language_version"] as number) : def.language_version;
  await ctx.tx.query(
    `INSERT INTO property_conflicts (id, workspace_id, property_id, author_id, source, language_version, base_rev)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (id) DO NOTHING`,
    [`${ctx.installId}:${op.opId}`, def.workspace_id, def.id, ctx.userId, source, languageVersion, baseRev],
  );
}

async function definition(ctx: Ctx, op: DbOp): Promise<Outcome> {
  const { tx } = ctx;
  if (op.op === "DELETE") throw new Rejection("invalid", "a definition goes with its property");
  if (op.op === "PUT") {
    // A PowerSync PUT carries every column the device wrote, rev included: the device sets 0 so its first edit has a
    // base. Any other value is the device claiming a revision only the server assigns.
    only(op.data, ["workspace_id", "database_id", "language_version", "source", "rev"]);
    if ("rev" in op.data && op.data["rev"] !== 0) throw new Rejection("invalid", "rev is assigned by the server");
    const db = await newIn(ctx, op);
    const props = await properties(tx, db.id);
    if (props.get(op.id)?.type !== "formula") throw new Rejection("not_found", "no formula property with this id");
    const source = op.data["source"] ?? "";
    const languageVersion = op.data["language_version"] ?? 1;
    checkSource(props, languageVersion, source, "");
    await tx.query("INSERT INTO formula_definition (id, workspace_id, database_id, language_version, source, rev, updated_by) VALUES ($1, $2, $3, $4, $5, 0, $6)", [
      op.id,
      db.workspace_id,
      db.id,
      languageVersion,
      source,
      ctx.userId,
    ]);
    return { status: "applied", rev: 0 };
  }
  only(op.data, ["language_version", "source"]);
  if (op.baseRev === undefined && op.afterOpId === undefined) throw new Rejection("invalid", "a definition edit needs baseRev or afterOpId");
  const db = await mayEdit(ctx, await databasePage(tx, await databaseOf(tx, "formula_definition", op.id)));
  const { rows } = await tx.query<Definition>(
    "SELECT id, workspace_id, database_id, source, language_version, rev FROM formula_definition WHERE id = $1 FOR UPDATE",
    [op.id],
  );
  const def = rows[0]!;
  // Dependency: the device's previous write to this definition must have applied (§4). If it didn't, this source
  // builds on one the server doesn't have: kept for its author like a conflict, not applied.
  let chainRev: number | undefined;
  if (op.afterOpId !== undefined) {
    const prior = await tx.query<{ status: string; rev: number | null }>(
      "SELECT status, rev FROM write_ledger WHERE user_id = $1 AND install_id = $2 AND op_id = $3",
      [ctx.userId, ctx.installId, op.afterOpId],
    );
    const p = prior.rows[0];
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
  const props = await properties(tx, db.id);
  const source = "source" in op.data ? op.data["source"] : def.source;
  const languageVersion = "language_version" in op.data ? op.data["language_version"] : def.language_version;
  checkSource(props, languageVersion, source, def.source);
  const rev = def.rev + 1;
  await tx.query("UPDATE formula_definition SET source = $2, language_version = $3, rev = $4, updated_by = $5, updated_at = now() WHERE id = $1", [
    op.id,
    source,
    languageVersion,
    rev,
    ctx.userId,
  ]);
  return { status: "applied", rev };
}

async function row(ctx: Ctx, op: DbOp): Promise<Outcome> {
  const { tx } = ctx;
  if (op.op === "DELETE") {
    await mayEdit(ctx, await databasePage(tx, await databaseOf(tx, "row_values", op.id)));
    await tx.query("DELETE FROM row_values WHERE id = $1", [op.id]);
    return { status: "applied" };
  }
  if (op.op === "PUT") {
    only(op.data, ["workspace_id", "database_id", "cells"]);
    const db = await newIn(ctx, op);
    const cells = cellsOf(op.data["cells"]);
    const props = await properties(tx, db.id);
    const members = await membersOf(tx, db.workspace_id);
    for (const [id, value] of Object.entries(cells)) checkCell(props.get(id), value, members);
    const set = Object.fromEntries(Object.entries(cells).filter(([, v]) => v !== null));
    const { rows } = await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM row_values WHERE database_id = $1", [db.id]);
    if (rows[0]!.n >= MAX_ROWS) throw new Rejection("limit", `at most ${MAX_ROWS} rows`);
    await tx.query("INSERT INTO row_values (id, workspace_id, database_id, cells) VALUES ($1, $2, $3, $4)", [op.id, db.workspace_id, db.id, JSON.stringify(set)]);
    return { status: "applied" };
  }
  only(op.data, ["cells"]);
  // The whole object arrives; only the cells this write changed are applied, each last writer winning.
  if (op.props === undefined) throw new Rejection("invalid", "a cell edit must list the properties it changed");
  const db = await mayEdit(ctx, await databasePage(tx, await databaseOf(tx, "row_values", op.id)));
  const cells = cellsOf(op.data["cells"]);
  const props = await properties(tx, db.id);
  const members = await membersOf(tx, db.workspace_id);
  const set: Record<string, unknown> = {};
  const clear: string[] = [];
  for (const id of op.props) {
    const value = cells[id] ?? null;
    checkCell(props.get(id), value, members);
    if (value === null) clear.push(id);
    else set[id] = value;
  }
  await tx.query("UPDATE row_values SET cells = (cells - $2::text[]) || $3::jsonb, updated_at = now() WHERE id = $1", [op.id, clear, JSON.stringify(set)]);
  return { status: "applied" };
}

const HANDLERS = { database_property: property, formula_definition: definition, row_values: row } as const;

/** Workspaces an upload touches, so their access locks are taken up front, in one order. */
async function workspacesOf(tx: pg.PoolClient, ops: readonly DbOp[]): Promise<string[]> {
  const ids = ops.map((o) => o.id);
  const dbs = ops.map((o) => o.data["database_id"]).filter((d): d is string => typeof d === "string");
  const { rows } = await tx.query<{ workspace_id: string }>(
    `SELECT workspace_id FROM database_property WHERE id = ANY($1) UNION SELECT workspace_id FROM formula_definition WHERE id = ANY($1)
     UNION SELECT workspace_id FROM row_values WHERE id = ANY($1) UNION SELECT workspace_id FROM page WHERE id = ANY($2)`,
    [ids, dbs],
  );
  const all = new Set(rows.map((r) => r.workspace_id));
  for (const o of ops) if (typeof o.data["workspace_id"] === "string") all.add(o.data["workspace_id"]);
  return [...all].sort();
}

/** Keys an operation writes, so a later operation in the request that touches a failed one is skipped (§4). */
const keysOf = (op: DbOp): string[] => (op.table === "row_values" && op.op === "PATCH" && op.props ? op.props.map((p) => `${op.id}#${p}`) : [op.id]);
const touchesFailed = (op: DbOp, failed: ReadonlySet<string>): boolean => failed.has(op.id) || keysOf(op).some((k) => failed.has(k));

async function applyOne(ctx: Ctx, op: DbOp, failed: Set<string>): Promise<Outcome> {
  if (op.createdAt > ctx.now + MAX_SKEW_MS) return { status: "rejected:clock" };
  if (ctx.now - op.createdAt > MAX_AGE_MS) return { status: "expired" };
  if (touchesFailed(op, failed)) return { status: "skipped:dependency" };
  await ctx.tx.query("SAVEPOINT op");
  try {
    const outcome = await HANDLERS[op.table](ctx, op);
    await ctx.tx.query("RELEASE SAVEPOINT op");
    return outcome;
  } catch (error) {
    await ctx.tx.query("ROLLBACK TO SAVEPOINT op");
    if (error instanceof Rejection) return { status: `rejected:${error.code}` };
    const code = (error as { code?: string }).code;
    if (code !== undefined && /^(22|23)/.test(code)) return { status: "rejected:invalid" };
    throw error;
  }
}

export type ApplyOptions = { now?: number };

/** Apply an upload. One result per operation; throws only for errors the client should retry (all rolled back). */
export async function applyUpload(pool: pg.Pool, userId: string, upload: Upload, { now = Date.now() }: ApplyOptions = {}): Promise<Result[]> {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    for (const ws of await workspacesOf(tx, upload.ops)) await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [ws]);
    const ctx: Ctx = { tx, userId, installId: upload.installId, now };
    const results: Result[] = [];
    const failed = new Set<string>();
    for (const op of upload.ops) {
      const key = [userId, upload.installId, op.opId];
      const claimed = await tx.query(
        "INSERT INTO write_ledger (user_id, install_id, op_id, hash, status) VALUES ($1, $2, $3, $4, 'pending') ON CONFLICT DO NOTHING RETURNING 1",
        [...key, op.hash],
      );
      if (claimed.rowCount === 0) {
        const { rows } = await tx.query<{ hash: string; status: Status; rev: number | null }>(
          "SELECT hash, status, rev FROM write_ledger WHERE user_id = $1 AND install_id = $2 AND op_id = $3",
          key,
        );
        const prior = rows[0]!;
        if (prior.hash !== op.hash) results.push({ opId: op.opId, status: "rejected:payload_mismatch" });
        else results.push({ opId: op.opId, status: "duplicate", originalStatus: prior.status, ...(prior.rev === null ? {} : { rev: prior.rev }) });
        continue;
      }
      const outcome = await applyOne(ctx, op, failed);
      if (outcome.status !== "applied" && outcome.status !== "conflict") for (const k of keysOf(op)) failed.add(k);
      await tx.query("UPDATE write_ledger SET status = $4, rev = $5 WHERE user_id = $1 AND install_id = $2 AND op_id = $3", [...key, outcome.status, outcome.rev ?? null]);
      results.push({ opId: op.opId, status: outcome.status, ...(outcome.rev === undefined ? {} : { rev: outcome.rev }) });
    }
    await tx.query("COMMIT");
    return results;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
  }
}
