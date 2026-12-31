import { MAX_DATABASES_PER_GUEST, MAX_RELATIONS_PER_GUEST, MAX_WORKSPACES_PER_USER } from "@workspace/access";
import { column, PowerSyncDatabase, Schema, Table, type AbstractPowerSyncDatabase } from "@powersync/node";
import { databaseUrl, migrate, newPool } from "@workspace/db";
import { DEV_POWERSYNC_SECRET, issueToken, POWERSYNC_AUDIENCE } from "@workspace/tokens";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyUpload } from "./upload/apply.ts";
import { parseUpload } from "./upload/parse.ts";

/**
 * The database streams (powersync/sync-config.yaml; M3 PR 2) against the real PowerSync service, as powersync.test.ts
 * does for pages: members get their workspace's databases, owners their Private ones, authors their conflicts while they
 * can read the database, and guests the databases shared with them, whole, with links only between databases they can
 * read (M3 PR 6a). A database of more than 1,000 rows and edges still syncs, since each table filters on its own
 * workspace or database column. Every check that a row is absent first waits for one the same person should have.
 */

const SERVICE = process.env["POWERSYNC_URL"] ?? "http://127.0.0.1:8090";
const WAIT_MS = 20_000;
const pool = newPool(databaseUrl(), 4);
const run = randomBytes(4).toString("hex");
const id = (name: string) => `${name}_${run}`;
const pid = (name: string) => `p_${`${name}_${run}`.padEnd(22, "_")}`;

const schema = new Schema({
  page: new Table({ workspace_id: column.text, parent_id: column.text, scope: column.text, kind: column.text, title: column.text, sort_key: column.text }),
  guest_page: new Table({ page_id: column.text, kind: column.text }),
  database_property: new Table({ database_id: column.text, workspace_id: column.text, position: column.text, property: column.text }),
  formula_definition: new Table({ database_id: column.text, workspace_id: column.text, language_version: column.integer, source: column.text, rev: column.integer }),
  database_view: new Table({ database_id: column.text, workspace_id: column.text, position: column.text, view: column.text }),
  row_values: new Table({ database_id: column.text, workspace_id: column.text, cells: column.text, unconverted: column.text }),
  relation_edge: new Table({ database_id: column.text, workspace_id: column.text, property_id: column.text, from_row: column.text, to_row: column.text }),
  property_conflicts: new Table({ property_id: column.text, source: column.text, base_rev: column.integer }),
  formula_graph_status: new Table({ database_id: column.text, state: column.text, effective_version: column.integer, date_target: column.integer }),
});

const clients: Array<{ db: PowerSyncDatabase; dir: string }> = [];
async function device(userId: string): Promise<AbstractPowerSyncDatabase> {
  const dir = mkdtempSync(join(tmpdir(), "fw-powersync-db-"));
  const db = new PowerSyncDatabase({ schema, database: { dbFilename: `${randomUUID()}.db`, dbLocation: dir, implementation: { type: "node:sqlite" } } });
  clients.push({ db, dir });
  await db.init();
  await db.connect(
    { fetchCredentials: async () => ({ endpoint: SERVICE, token: issueToken({ sub: userId, name: userId }, { secret: DEV_POWERSYNC_SECRET, audience: POWERSYNC_AUDIENCE }) }), uploadData: async () => {} },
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
async function upload(actor: string, ops: Array<{ op: "PUT" | "PATCH" | "DELETE"; table: string; id: string; data: Record<string, unknown>; meta?: Record<string, unknown> }>): Promise<string[]> {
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
// a formula, a view, two rows and an edge between them, and a link from its first row to a row of another database,
// which isn't shared; the member has a Private database with one row.
const W = id("w");
const [DB, PRIV, OTHER] = [id("db"), id("priv"), id("other")];
const [R1, R2, PR, R3] = [id("r1"), id("r2"), id("pr"), id("r3")];
const [TEXT, F, REL, XREL] = [pid("text"), pid("f"), pid("rel"), pid("xrel")];
const [OF, XSUM] = [pid("of"), pid("xsum")];
const XEDGE = id("xe");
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
    database(W, OTHER),
    ...row(W, OTHER, R3),
    addProp(DB, property(XREL, "relation", { targetDatabaseId: OTHER })),
    // A formula in OTHER, and a rollup of it in DB: the server's graph status of each (M3 PR 6c).
    addProp(OTHER, property(OF, "formula")),
    { op: "PUT", table: "formula_definition", id: OF, data: { database_id: OTHER, language_version: 1, source: "2", rev: 0 } },
    addProp(DB, property(XSUM, "rollup", { relationPropertyId: XREL, targetPropertyId: OF, aggregate: "count" })),
    ...row(W, DB, R1),
    ...row(W, DB, R2),
    { op: "PUT", table: "relation_edge", id: XEDGE, data: { property_id: XREL, from_row: R1, to_row: R3 } },
    { op: "PATCH", table: "row_values", id: R1, data: { cells: JSON.stringify({ [TEXT]: "héllo 👋" }) }, meta: { props: [TEXT] } },
    { op: "PUT", table: "relation_edge", id: id("e"), data: { property_id: REL, from_row: R1, to_row: R2 } },
    { op: "PUT", table: "page_share", id: `${guest}:${DB}`, data: { level: "edit" } },
  ]);
  expect(made.every((s) => s === "applied"), made.join()).toBe(true);
  expect(await upload(member, [database(W, PRIV, "private"), ...row(W, PRIV, PR, "private")])).toEqual(["applied", "applied", "applied"]);
  // A losing formula edit by the member, and one by the guest, each kept for its author alone.
  expect(await upload(member, [{ op: "PATCH", table: "formula_definition", id: F, data: { source: "2" }, meta: { baseRev: 9 } }])).toEqual(["conflict"]);
  expect(await upload(guest, [{ op: "PATCH", table: "formula_definition", id: F, data: { source: "3" }, meta: { baseRev: 9 } }])).toEqual(["conflict"]);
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
    await until(db, "SELECT id FROM relation_edge", (rows) => rows.length === 3);
    expect(await db.getAll("SELECT id, kind FROM page WHERE workspace_id = ? AND parent_id IS NULL AND scope = 'workspace' ORDER BY id", [W])).toEqual(
      [DB, OTHER].sort().map((id) => ({ id, kind: "database" })),
    );
    expect(await count(db, "database_property", "database_id = ?", [DB])).toBe(5);
    expect(await db.getAll("SELECT source, rev FROM formula_definition WHERE id = ?", [F])).toEqual([{ source: "1", rev: 0 }]);
    expect(await count(db, "database_view", "database_id = ?", [DB])).toBe(1);
    const cells = await db.getAll<{ cells: string }>("SELECT cells FROM row_values WHERE id = ?", [R1]);
    expect(JSON.parse(cells[0]!.cells)).toEqual({ [TEXT]: "héllo 👋" });
    // A member holds every database, and computes formulas' graph status themselves.
    expect(await count(db, "formula_graph_status")).toBe(0);
  });

  it("gives an owner their Private database, and an author their conflicts", async () => {
    const db = await device(member);
    await until(db, "SELECT id FROM row_values WHERE database_id = ?", has(PR), [PRIV]);
    expect(await count(db, "page", "id = ? AND kind = 'database'", [PRIV])).toBe(1);
    const conflicts = await until<{ source: string; base_rev: number }>(db, "SELECT source, base_rev FROM property_conflicts", (rows) => rows.length === 1);
    expect(conflicts).toEqual([{ source: "2", base_rev: 9 }]);
  });

  it("gives a guest the database shared with them, whole: its rows, properties, formula source, view, values, its own link, and their conflicts", async () => {
    const db = await device(guest);
    await until(db, "SELECT id FROM relation_edge", has(id("e")));
    expect(await db.getAll("SELECT page_id, kind FROM guest_page WHERE page_id = ?", [DB])).toEqual([{ page_id: DB, kind: "database" }]);
    expect(await db.getAll("SELECT id FROM page WHERE kind = 'row' ORDER BY id")).toEqual([R1, R2].sort().map((id) => ({ id })));
    expect(await count(db, "database_property", "database_id = ?", [DB])).toBe(5);
    expect(await db.getAll("SELECT source FROM formula_definition WHERE id = ?", [F])).toEqual([{ source: "1" }]);
    expect(await count(db, "database_view", "database_id = ?", [DB])).toBe(1);
    expect(JSON.parse((await db.getAll<{ cells: string }>("SELECT cells FROM row_values WHERE id = ?", [R1]))[0]!.cells)).toEqual({ [TEXT]: "héllo 👋" });
    expect(await until(db, "SELECT source FROM property_conflicts", (rows) => rows.length === 1)).toEqual([{ source: "3" }]);
    // The server's graph status of the database's formula and rollup, which reaches OTHER's formula.
    expect(await until(db, "SELECT id, database_id, state, effective_version, date_target FROM formula_graph_status ORDER BY id", (rows) => rows.length === 2)).toEqual(
      [F, XSUM].sort().map((p) => ({ id: p, database_id: DB, state: "ok", effective_version: 1, date_target: 0 })),
    );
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

  it("gives a guest nothing of a database not shared with them, not even a link to its rows from one that is", async () => {
    const db = await device(guest);
    await until(db, "SELECT id FROM relation_edge", has(id("e")));
    for (const table of ["database_property", "formula_definition", "database_view", "row_values", "relation_edge"]) {
      expect(await count(db, table, "database_id IN (?, ?)", [OTHER, PRIV]), table).toBe(0);
    }
    expect(await count(db, "relation_edge", "id = ?", [XEDGE])).toBe(0);
    expect(await count(db, "page", "id IN (?, ?, ?)", [OTHER, R3, PR])).toBe(0);
    expect(await count(db, "guest_page", "kind = 'row'")).toBe(0);
    expect(await count(db, "formula_graph_status", "database_id <> ?", [DB])).toBe(0);
    // The member's conflict isn't theirs.
    expect(await db.getAll("SELECT source FROM property_conflicts")).toEqual([{ source: "3" }]);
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

  it("sends a guest a link between two databases once both are shared, and takes the first's tables off when its share goes", async () => {
    const db = await device(guest);
    await until(db, "SELECT id FROM row_values", has(R1));
    expect(await upload(owner, [{ op: "PUT", table: "page_share", id: `${guest}:${OTHER}`, data: { level: "view" } }])).toEqual(["applied"]);
    await until(db, "SELECT id FROM relation_edge", has(XEDGE));
    expect(await count(db, "row_values", "id = ?", [R3])).toBe(1);
    await until(db, "SELECT id FROM formula_graph_status WHERE database_id = ?", has(OF), [OTHER]);
    // A share revoked: the database, its rows and the guest's conflict on it leave; the other database stays.
    expect(await upload(owner, [{ op: "DELETE", table: "page_share", id: `${guest}:${DB}`, data: {} }])).toEqual(["applied"]);
    await until(db, "SELECT id FROM row_values WHERE database_id = ?", (rows) => rows.length === 0, [DB]);
    await until(db, "SELECT id FROM property_conflicts", (rows) => rows.length === 0);
    for (const table of ["database_property", "formula_definition", "database_view", "relation_edge", "formula_graph_status"]) {
      await until(db, `SELECT id FROM ${table} WHERE database_id = ?`, (rows) => rows.length === 0, [DB]);
    }
    expect(await count(db, "page", "parent_id = ?", [DB])).toBe(0);
    expect(await count(db, "row_values", "id = ?", [R3])).toBe(1);
    // Shared again, for the tests after this one.
    expect(await upload(owner, [{ op: "PUT", table: "page_share", id: `${guest}:${DB}`, data: { level: "edit" } }])).toEqual(["applied"]);
    expect(await upload(owner, [{ op: "DELETE", table: "page_share", id: `${guest}:${OTHER}`, data: {} }])).toEqual(["applied"]);
    await until<{ id: string }>(db, "SELECT id FROM relation_edge", (rows) => !rows.some((r) => r.id === XEDGE) && rows.some((r) => r.id === id("e")));
  }, 60_000);

  it("syncs a database of more than 1,000 rows to a guest: a database costs a guest one parameter result", async () => {
    const big = id("wg");
    const [host, visitor] = [await account("hal"), await account("vic")];
    const [bigDb] = [id("gdb")];
    await pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'Shared')", [big]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'guest')", [big, host, visitor]);
    expect(await upload(host, [database(big, bigDb), { op: "PUT", table: "page_share", id: `${visitor}:${bigDb}`, data: { level: "view" } }])).toEqual(["applied", "applied"]);
    await pool.query(
      `INSERT INTO app.page (id, workspace_id, parent_id, kind, title, sort_key) SELECT $1 || '_r' || n, $2, $1, 'row', 'Row ' || n, lpad(n::text, 5, '0') FROM generate_series(1, 1200) n`,
      [bigDb, big],
    );
    await pool.query(`INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) SELECT $1 || '_r' || n, $1, $2, 'workspace', '{}' FROM generate_series(1, 1200) n`, [bigDb, big]);
    const db = await device(visitor);
    await until(db, "SELECT count(*) AS id FROM row_values WHERE database_id = ?", (rows: Array<{ id: number }>) => Number(rows[0]!.id) === 1200, [bigDb]);
    await until(db, "SELECT count(*) AS id FROM page WHERE parent_id = ?", (rows: Array<{ id: number }>) => Number(rows[0]!.id) === 1200, [bigDb]);
    // The rows reach them with the database, not as guest rows of their own.
    expect(await count(db, "guest_page")).toBe(1);
  }, 60_000);

  it("syncs someone at every cap at once: 500 workspaces, 200 shared databases and 1,000 relations between them", async () => {
    // Past PowerSync's limit they would get nothing at all (PSYNC_S2305), so the limit is above what these add up to
    // (powersync/service.yaml; decision 0201). One workspace has them as a guest, the rest as a member, which costs most.
    const [host, busy] = [await account("hob"), await account("bee")];
    const many = `wm_${run}`;
    await pool.query("INSERT INTO app.workspace (id, name) SELECT 'n' || g || '_' || $1, 'W' || g FROM generate_series(1, $2::int) g", [many, MAX_WORKSPACES_PER_USER]);
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) SELECT 'n' || g || '_' || $1, $2, CASE g WHEN 1 THEN 'guest' ELSE 'member' END FROM generate_series(1, $3::int) g", [many, busy, MAX_WORKSPACES_PER_USER]);
    const shared = `n1_${many}`;
    await pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'owner')", [shared, host]);
    const top = id("top");
    expect(await upload(host, [{ op: "PUT", table: "page", id: top, data: { workspace_id: shared, sort_key: "a", title: "Top" } }])).toEqual(["applied"]);
    await pool.query("INSERT INTO app.page (id, workspace_id, parent_id, kind, title, sort_key) SELECT 'd' || g || '_' || $1, $1, $2, 'database', 'D' || g, 'a' FROM generate_series(1, $3::int) g", [shared, top, MAX_DATABASES_PER_GUEST]);
    await pool.query(
      `INSERT INTO app.database_property (id, database_id, workspace_id, position, property)
       SELECT x.id, x.at, $1, 'a', jsonb_build_object('id', x.id, 'name', 'R' || g, 'type', 'relation', 'targetDatabaseId', x.target)
         FROM generate_series(1, $2::int) g, LATERAL (SELECT 'pr' || g || '_' || $1 AS id, 'd' || (1 + g % $3::int) || '_' || $1 AS at, 'd' || (1 + (g + 1) % $3::int) || '_' || $1 AS target) x`,
      [shared, MAX_RELATIONS_PER_GUEST, MAX_DATABASES_PER_GUEST],
    );
    expect(await upload(host, [{ op: "PUT", table: "page_share", id: `${busy}:${top}`, data: { level: "view" } }])).toEqual(["applied"]);
    expect((await pool.query("SELECT count(*)::int AS n FROM app.guest_relation WHERE user_id = $1", [busy])).rows[0].n).toBe(MAX_RELATIONS_PER_GUEST);
    const db = await device(busy);
    await until(db, "SELECT count(*) AS id FROM database_property", (rows: Array<{ id: number }>) => Number(rows[0]!.id) === MAX_RELATIONS_PER_GUEST);
    expect(await count(db, "guest_page")).toBe(MAX_DATABASES_PER_GUEST + 1);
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
