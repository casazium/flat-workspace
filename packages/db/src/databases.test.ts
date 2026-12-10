import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0015 (M3 PR 2, decision 0046): pages have a kind, and a database's properties, formula sources, views,
 * rows and relation edges carry its workspace, section and owner, kept by triggers from the database's page whoever
 * writes them. `old` stops at 0014 holding pages, to show they become plain pages; `db` is fully migrated.
 */

let old: TestDatabase;
let db: TestDatabase;
let applied: string[];
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const prop = { id: "p_title", name: "Title", type: "text", version: 0, deletedAt: null };

beforeAll(async () => {
  [old, db] = await Promise.all([testDatabase(undefined, { migrated: false }), testDatabase()]);
  await migrate(old.pool, readMigrations().filter((m) => m.id < "0015_databases"));
  await old.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
  await old.pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('p1', 'w1', 'a')");
  applied = await migrate(old.pool, readMigrations().filter((m) => m.id <= "0015_databases"));
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u1', 'U', 'u1@example.test', true), ('u2', 'V', 'u2@example.test', true)`);
  await q("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w1', 'u1', 'owner'), ('w1', 'u2', 'member')");
}, 60_000);
afterAll(async () => {
  await Promise.all([old.drop(), db.drop()]);
});
beforeEach(async () => {
  await q("DELETE FROM app.page");
  await q("INSERT INTO app.page (id, workspace_id, sort_key, kind, title) VALUES ('d1', 'w1', 'a', 'database', 'Tasks'), ('plain', 'w1', 'b', 'page', 'Notes')");
  await q("INSERT INTO app.page (id, workspace_id, parent_id, sort_key, kind) VALUES ('r1', 'w1', 'd1', 'a', 'row'), ('r2', 'w1', 'd1', 'b', 'row')");
  await q("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ('p_title', 'd1', 'w1', 'workspace', 'a', $1)", [JSON.stringify(prop)]);
});

const copies = async (table: string) =>
  (await q(`SELECT workspace_id, scope, owner_id, owner_removed FROM app.${table} ORDER BY id`)).rows as { workspace_id: string; scope: string; owner_id: string | null; owner_removed: boolean }[];
const fill = async () => {
  await q("INSERT INTO app.formula_definition (id, database_id, workspace_id, scope) VALUES ('p_title', 'd1', 'w2', 'private')");
  await q("INSERT INTO app.database_view (id, database_id, workspace_id, scope, position, view) VALUES ('v1', 'd1', 'w2', 'private', 'a', '{}')");
  await q("INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) VALUES ('r1', 'd1', 'w2', 'private', '{}')");
  await q("INSERT INTO app.relation_edge (id, database_id, workspace_id, scope, property_id, from_row, to_row) VALUES ('e1', 'd1', 'w2', 'private', 'p_title', 'r1', 'r2')");
};
const TABLES = ["database_property", "formula_definition", "database_view", "row_values", "relation_edge"];

describe("positive", () => {
  it("applies 0015 on a database at 0014, and existing pages become plain pages", async () => {
    expect(applied).toEqual(["0015_databases"]);
    expect((await old.pool.query("SELECT kind FROM app.page WHERE id = 'p1'")).rows).toEqual([{ kind: "page" }]);
  });

  it("gives every database table its database's workspace and section, whatever the writer named", async () => {
    await fill();
    for (const table of TABLES) expect(await copies(table), table).toEqual([{ workspace_id: "w1", scope: "workspace", owner_id: null, owner_removed: false }]);
  });

  it("moves every table with its database into a Private section and back", async () => {
    await fill();
    await q("UPDATE app.page SET scope = 'private', owner_id = 'u2' WHERE id IN ('d1', 'r1', 'r2')");
    for (const table of TABLES) expect(await copies(table), table).toEqual([{ workspace_id: "w1", scope: "private", owner_id: "u2", owner_removed: false }]);
    await q("UPDATE app.workspace_member SET removed_at = now() WHERE user_id = 'u2'");
    for (const table of TABLES) expect((await copies(table))[0]!.owner_removed, table).toBe(true);
    await q("UPDATE app.workspace_member SET removed_at = NULL WHERE user_id = 'u2'");
    await q("UPDATE app.page SET scope = 'workspace', owner_id = NULL WHERE id IN ('d1', 'r1', 'r2')");
    for (const table of TABLES) expect(await copies(table), table).toEqual([{ workspace_id: "w1", scope: "workspace", owner_id: null, owner_removed: false }]);
  });

  it("deletes a database's tables with its page, and a row's values and edges with the row", async () => {
    await fill();
    await q("DELETE FROM app.page WHERE id = 'r2'");
    expect((await q("SELECT count(*)::int AS n FROM app.relation_edge")).rows[0].n).toBe(0);
    await q("DELETE FROM app.page WHERE id IN ('r1', 'd1')");
    for (const table of TABLES) expect((await q(`SELECT count(*)::int AS n FROM app.${table}`)).rows[0].n, table).toBe(0);
  });
});

describe("negative", () => {
  it("refuses any table's row for a page that isn't a database, or no page", async () => {
    for (const id of ["plain", "r1", "missing"]) {
      await expect(q("INSERT INTO app.database_view (id, database_id, workspace_id, scope, position, view) VALUES ('v9', $1, 'w1', 'workspace', 'a', '{}')", [id]), id).rejects.toThrow(/not found/);
    }
  });

  it("refuses values for a page that isn't a row of that database, and edges that don't join rows", async () => {
    await q("INSERT INTO app.page (id, workspace_id, sort_key, kind) VALUES ('d2', 'w1', 'c', 'database')");
    await q("INSERT INTO app.page (id, workspace_id, parent_id, sort_key, kind) VALUES ('r3', 'w1', 'd2', 'a', 'row')");
    for (const row of ["plain", "r3", "d1"]) {
      await expect(q("INSERT INTO app.row_values (id, database_id, workspace_id, scope) VALUES ($1, 'd1', 'w1', 'workspace')", [row]), row).rejects.toThrow(/isn't a row/);
    }
    await expect(q("INSERT INTO app.relation_edge (id, database_id, workspace_id, scope, property_id, from_row, to_row) VALUES ('e2', 'd1', 'w1', 'workspace', 'p_title', 'r3', 'r1')")).rejects.toThrow(/joins two rows/);
    await expect(q("INSERT INTO app.relation_edge (id, database_id, workspace_id, scope, property_id, from_row, to_row) VALUES ('e2', 'd1', 'w1', 'workspace', 'p_title', 'r1', 'plain')")).rejects.toThrow(/joins two rows/);
  });

  it("refuses changing a page's kind, an unknown kind, and cells that aren't an object", async () => {
    await expect(q("UPDATE app.page SET kind = 'database' WHERE id = 'plain'")).rejects.toThrow(/fixed/);
    await expect(q("INSERT INTO app.page (id, workspace_id, sort_key, kind) VALUES ('x', 'w1', 'a', 'table')")).rejects.toThrow(/kind/);
    await expect(q("INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) VALUES ('r1', 'd1', 'w1', 'workspace', '[]')")).rejects.toThrow(/cells/);
  });

  it("refuses an edge twice, a negative rev and a conflict for a missing property", async () => {
    await fill();
    await expect(q("INSERT INTO app.relation_edge (id, database_id, workspace_id, scope, property_id, from_row, to_row) VALUES ('e9', 'd1', 'w1', 'workspace', 'p_title', 'r1', 'r2')")).rejects.toThrow(/unique/);
    await expect(q("UPDATE app.formula_definition SET rev = -1")).rejects.toThrow(/rev/);
    await expect(q("INSERT INTO app.property_conflicts (id, workspace_id, property_id, author_id, source, language_version, base_rev) VALUES ('c1', 'w1', 'p_none', 'u1', '1', 1, 0)")).rejects.toThrow("property p_none not found");
  });
});

describe("edge cases", () => {
  it("leaves the tables untouched when the database page changes only its title", async () => {
    await fill();
    const version = async () => (await q("SELECT xmin::text AS x FROM app.row_values")).rows[0].x as string;
    const was = await version();
    await q("UPDATE app.page SET title = 'Renamed' WHERE id = 'd1'");
    expect(await version()).toBe(was);
  });

  it("keeps a writer's attempt to change a copied column from sticking", async () => {
    await fill();
    await q("UPDATE app.row_values SET scope = 'private', owner_id = 'u1', workspace_id = 'w2'");
    expect(await copies("row_values")).toEqual([{ workspace_id: "w1", scope: "workspace", owner_id: null, owner_removed: false }]);
  });

  it("publishes the six new tables to PowerSync, and the ledger records a revision", async () => {
    const { rows } = await q("SELECT tablename FROM pg_publication_tables WHERE pubname = 'powersync' AND schemaname = 'app' ORDER BY tablename");
    const names = rows.map((r) => r.tablename as string);
    for (const t of [...TABLES, "property_conflicts"]) expect(names).toContain(t);
    expect((await q("SELECT column_name FROM information_schema.columns WHERE table_schema = 'app' AND table_name = 'write_ledger' AND column_name = 'rev'")).rowCount).toBe(1);
  });
});
