import { column, PowerSyncDatabase, Schema, Table, type AbstractPowerSyncDatabase } from "@powersync/node";
import { databaseUrl, migrate, newPool } from "@workspace/db";
import { DEV_SECRET, issueToken, POWERSYNC_AUDIENCE } from "@workspace/tokens";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyUpload } from "./upload/apply.ts";
import { parseUpload } from "./upload/parse.ts";

/**
 * The database streams (powersync/sync-config.yaml; M3 PR 2) against the real PowerSync service, as powersync.test.ts
 * does for pages: members get their workspace's databases, owners their Private ones, authors their conflicts, and
 * guests none of it until M3 PR 6. A database of more than 1,000 rows and edges still syncs, since each table filters
 * on its own workspace column. Every check that a row is absent first waits for one the same person should have.
 */

const SERVICE = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8090";
const WAIT_MS = 20_000;
const pool = newPool(databaseUrl(), 4);
const run = randomBytes(4).toString("hex");
const id = (name: string) => `${name}_${run}`;
const pid = (name: string) => `p_${`${name}_${run}`.padEnd(22, "_")}`;

const schema = new Schema({
  page: new Table({ workspace_id: column.text, parent_id: column.text, scope: column.text, kind: column.text, title: column.text, sort_key: column.text }),
  guest_page: new Table({ page_id: column.text }),
  database_property: new Table({ database_id: column.text, workspace_id: column.text, position: column.text, property: column.text }),
  formula_definition: new Table({ database_id: column.text, workspace_id: column.text, language_version: column.integer, source: column.text, rev: column.integer }),
  database_view: new Table({ database_id: column.text, workspace_id: column.text, position: column.text, view: column.text }),
  row_values: new Table({ database_id: column.text, workspace_id: column.text, cells: column.text, unconverted: column.text }),
  relation_edge: new Table({ database_id: column.text, workspace_id: column.text, property_id: column.text, from_row: column.text, to_row: column.text }),
  property_conflicts: new Table({ property_id: column.text, source: column.text, base_rev: column.integer }),
});

const clients: Array<{ db: PowerSyncDatabase; dir: string }> = [];
async function device(userId: string): Promise<AbstractPowerSyncDatabase> {
  const dir = mkdtempSync(join(tmpdir(), "fw-powersync-db-"));
  const db = new PowerSyncDatabase({ schema, database: { dbFilename: `${randomUUID()}.db`, dbLocation: dir, implementation: { type: "node:sqlite" } } });
  clients.push({ db, dir });
  await db.init();
  await db.connect(
    { fetchCredentials: async () => ({ endpoint: SERVICE, token: issueToken({ sub: userId, name: userId }, { secret: DEV_SECRET, audience: POWERSYNC_AUDIENCE }) }), uploadData: async () => {} },
    { retryDelayMs: 200 },
  );
  return db;
}
async function until<T>(db: AbstractPowerSyncDatabase, sql: string, ready: (rows: T[]) => boolean, params: unknown[] = []): Promise<T[]> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    const rows = await db.getAll<T>(sql, params);
    if (ready(rows)) return rows;
    if (Date.now() > deadline) throw new Error(`timed out waiting on ${sql}: last saw ${JSON.stringify(rows)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const count = async (db: AbstractPowerSyncDatabase, table: string, where = "1 = 1", params: unknown[] = []) =>
  Number((await db.getAll<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE ${where}`, params))[0]!.n);
const has = (want: string) => (rows: Array<{ id: string }>) => rows.some((r) => r.id === want);

async function account(name: string): Promise<string> {
  const user = id(name);
  await pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [user]);
  return user;
}
let opCount = 0;
async function upload(actor: string, ops: Array<{ op: "PUT" | "PATCH"; table: string; id: string; data: Record<string, unknown>; meta?: Record<string, unknown> }>): Promise<string[]> {
  const parsed = parseUpload({
    installId: `psd_${run}`,
    ops: ops.map((o) => ({ op: o.op, table: o.table, id: o.id, data: o.data, metadata: JSON.stringify({ opId: `psd_${run}_${++opCount}`, createdAt: Date.now(), ...o.meta }) })),
  });
  return (await applyUpload(pool, actor, parsed)).results.map((r) => r.status);
}
const property = (p: string, type: string, extra: Record<string, unknown> = {}) => ({ id: p, name: `N${p.slice(2, 8)}`, version: 0, deletedAt: null, type, ...extra });
const database = (ws: string, dbId: string, scope = "workspace") => ({ op: "PUT" as const, table: "page", id: dbId, data: { workspace_id: ws, sort_key: "a", title: dbId, kind: "database", scope } });
const row = (ws: string, dbId: string, rowId: string, scope = "workspace") => [
  { op: "PUT" as const, table: "page", id: rowId, data: { workspace_id: ws, parent_id: dbId, sort_key: "a", title: rowId, kind: "row", scope } },
  { op: "PUT" as const, table: "row_values", id: rowId, data: { database_id: dbId, cells: "{}" } },
];
const addProp = (dbId: string, p: ReturnType<typeof property>) => ({ op: "PUT" as const, table: "database_property", id: p.id, data: { database_id: dbId, position: "a", property: JSON.stringify(p) } });

// One workspace: an owner, a member and a guest with an edit share on the database. The database has a text property,
// a formula, a view, two rows and an edge between them; the member has a Private database with one row.
const W = id("w");
const [DB, PRIV] = [id("db"), id("priv")];
const [R1, R2, PR] = [id("r1"), id("r2"), id("pr")];
const [TEXT, F, REL] = [pid("text"), pid("f"), pid("rel")];
let owner: string, member: string, guest: string;

beforeAll(async () => {
  const live = await fetch(`${SERVICE}/probes/liveness`).then(
    (r) => r.ok,
    () => false,
  );
  if (!live) throw new Error(`PowerSync isn't reachable at ${SERVICE}: migrate, then start powersync-app (CLAUDE.md, "Commands")`);
  await migrate(pool);
  [owner, member, guest] = [await account("dora"), await account("mel"), await account("gil")];
  await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Databases')", [W]);
  await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'guest')", [W, owner, member, guest]);
  const made = await upload(owner, [
    database(W, DB),
    addProp(DB, property(TEXT, "text")),
    addProp(DB, property(F, "formula")),
    addProp(DB, property(REL, "relation", { targetDatabaseId: DB, backlinkPropertyId: REL })),
    { op: "PUT", table: "formula_definition", id: F, data: { database_id: DB, language_version: 1, source: "1", rev: 0 } },
    { op: "PUT", table: "database_view", id: id("v"), data: { database_id: DB, position: "a", view: JSON.stringify({ id: id("v"), databaseId: DB, name: "All", type: "table" }) } },
    ...row(W, DB, R1),
    ...row(W, DB, R2),
    { op: "PATCH", table: "row_values", id: R1, data: { cells: JSON.stringify({ [TEXT]: "héllo 👋" }) }, meta: { props: [TEXT] } },
    { op: "PUT", table: "relation_edge", id: id("e"), data: { property_id: REL, from_row: R1, to_row: R2 } },
    { op: "PUT", table: "page_share", id: `${guest}:${DB}`, data: { level: "edit" } },
  ]);
  expect(made.every((s) => s === "applied"), made.join()).toBe(true);
  expect(await upload(member, [database(W, PRIV, "private"), ...row(W, PRIV, PR, "private")])).toEqual(["applied", "applied", "applied"]);
  // A losing formula edit by the member, kept for them alone.
  expect(await upload(member, [{ op: "PATCH", table: "formula_definition", id: F, data: { source: "2" }, meta: { baseRev: 9 } }])).toEqual(["conflict"]);
}, 60_000);

afterAll(async () => {
  for (const { db, dir } of clients) {
    await db.disconnectAndClear().catch(() => {});
    await db.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
  await pool.query("DELETE FROM app.workspace WHERE id LIKE $1", [`%_${run}`]);
  await pool.query(`DELETE FROM auth."user" WHERE id LIKE $1`, [`%_${run}`]);
  await pool.end();
});

describe("positive", () => {
  it("gives a member the workspace's database: its kind, properties, formula, view, rows with their cells, and edges", async () => {
    const db = await device(member);
    await until(db, "SELECT id FROM relation_edge", (rows) => rows.length === 2);
    expect(await db.getAll("SELECT id, kind FROM page WHERE workspace_id = ? AND parent_id IS NULL AND scope = 'workspace'", [W])).toEqual([{ id: DB, kind: "database" }]);
    expect(await count(db, "database_property", "database_id = ?", [DB])).toBe(3);
    expect(await db.getAll("SELECT source, rev FROM formula_definition WHERE id = ?", [F])).toEqual([{ source: "1", rev: 0 }]);
    expect(await count(db, "database_view", "database_id = ?", [DB])).toBe(1);
    const cells = await db.getAll<{ cells: string }>("SELECT cells FROM row_values WHERE id = ?", [R1]);
    expect(JSON.parse(cells[0]!.cells)).toEqual({ [TEXT]: "héllo 👋" });
  });

  it("gives an owner their Private database, and an author their conflicts", async () => {
    const db = await device(member);
    await until(db, "SELECT id FROM row_values WHERE database_id = ?", has(PR), [PRIV]);
    expect(await count(db, "page", "id = ? AND kind = 'database'", [PRIV])).toBe(1);
    const conflicts = await until<{ source: string; base_rev: number }>(db, "SELECT source, base_rev FROM property_conflicts", (rows) => rows.length === 1);
    expect(conflicts).toEqual([{ source: "2", base_rev: 9 }]);
  });
});

describe("negative", () => {
  it("gives nobody else a member's Private database, or their conflicts", async () => {
    const db = await device(owner);
    await until(db, "SELECT id FROM row_values", has(R2));
    for (const table of ["database_property", "database_view", "row_values", "relation_edge", "formula_definition"]) {
      expect(await count(db, table, "database_id = ?", [PRIV]), table).toBe(0);
    }
    expect(await count(db, "page", "id IN (?, ?)", [PRIV, PR])).toBe(0);
    expect(await count(db, "property_conflicts")).toBe(0);
  });

  it("gives a guest, even one with an edit share on the database, none of its tables until M3 PR 6", async () => {
    const db = await device(guest);
    await until(db, "SELECT page_id AS id FROM guest_page", has(DB));
    for (const table of ["database_property", "formula_definition", "database_view", "row_values", "relation_edge"]) expect(await count(db, table), table).toBe(0);
  });
});

describe("edge cases", () => {
  it("syncs a database of more than 1,000 rows and edges to a member: a workspace costs one parameter result", async () => {
    // Joined through page, each row would cost a parameter result, and past 1,000 the member would get nothing at all.
    const big = id("wbig");
    const reader = await account("rho");
    const [bigDb, rel] = [id("bigdb"), pid("bigrel")];
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Big')", [big]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [big, reader]);
    expect(await upload(reader, [database(big, bigDb), addProp(bigDb, property(rel, "relation", { targetDatabaseId: bigDb }))])).toEqual(["applied", "applied"]);
    await pool.query(
      `INSERT INTO app.page (id, workspace_id, parent_id, kind, title, sort_key) SELECT $1 || '_r' || n, $2, $1, 'row', 'Row ' || n, lpad(n::text, 5, '0') FROM generate_series(1, 1200) n`,
      [bigDb, big],
    );
    await pool.query(
      `INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) SELECT $1 || '_r' || n, $1, $2, 'workspace', jsonb_build_object('n', n) FROM generate_series(1, 1200) n`,
      [bigDb, big],
    );
    await pool.query(
      `INSERT INTO app.relation_edge (id, database_id, workspace_id, scope, property_id, from_row, to_row)
       SELECT $1 || '_e' || n, $1, $2, 'workspace', $3, $1 || '_r' || n, $1 || '_r' || (n % 1200 + 1) FROM generate_series(1, 1200) n`,
      [bigDb, big, rel],
    );
    const db = await device(reader);
    // Each table was written in its own transaction, so they may arrive in separate checkpoints: wait for all three.
    const all = (rows: Array<{ id: number }>) => Number(rows[0]!.id) === 1200;
    await until(db, "SELECT count(*) AS id FROM row_values WHERE database_id = ?", all, [bigDb]);
    await until(db, "SELECT count(*) AS id FROM relation_edge WHERE database_id = ?", all, [bigDb]);
    expect(await count(db, "page", "parent_id = ? AND kind = 'row'", [bigDb])).toBe(1200);
  }, 60_000);

  it("takes a Private database's tables off its owner's device when they are removed", async () => {
    const leaver = await account("lee");
    const [ldb, lrow] = [id("ldb"), id("lrow")];
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [W, leaver]);
    expect(await upload(leaver, [database(W, ldb, "private"), ...row(W, ldb, lrow, "private")])).toEqual(["applied", "applied", "applied"]);
    const db = await device(leaver);
    await until(db, "SELECT id FROM row_values", has(lrow));
    await pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = $1 AND user_id = $2", [W, leaver]);
    await until(db, "SELECT id FROM row_values", (rows) => rows.length === 0);
    expect(await count(db, "page", "id = ?", [ldb])).toBe(0);
  });
});
