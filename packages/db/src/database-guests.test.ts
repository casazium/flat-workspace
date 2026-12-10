import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0016 (M3 PR 6a, decision 0052): guest rows say what kind of page they are, and hold no database rows; the
 * relation properties whose two databases a guest can read are kept in `guest_relation`; and a lost formula edit
 * carries its database's section. `old` stops at 0015 holding a guest's row of a database row and a conflict, to show
 * the migration moves them on; `db` is fully migrated.
 */

let old: TestDatabase;
let db: TestDatabase;
let applied: string[];
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);
const relation = (id: string, target: string, type = "relation") => JSON.stringify({ id, name: id, version: 0, deletedAt: null, type, targetDatabaseId: target });
const seed = async (run: (sql: string, params?: unknown[]) => Promise<unknown>) => {
  await run("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
  await run(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('g', 'G', 'g@example.test', true), ('h', 'H', 'h@example.test', true)`);
  await run("INSERT INTO app.page (id, workspace_id, sort_key, kind, title) VALUES ('d1', 'w1', 'a', 'database', 'Tasks'), ('d2', 'w1', 'b', 'database', 'Projects')");
  await run("INSERT INTO app.page (id, workspace_id, parent_id, sort_key, kind) VALUES ('r1', 'w1', 'd1', 'a', 'row'), ('r2', 'w1', 'd2', 'a', 'row')");
  await run("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ('p_rel', 'd1', 'w1', 'workspace', 'a', $1)", [relation("p_rel", "d2")]);
};
const guestRow = (user: string, page: string, kind = "page") =>
  q("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, kind, title, sort_key) VALUES ($1, $2, $3, 'w1', 'view', $4, 't', 'a')", [`${user}:${page}`, user, page, kind]);
const relations = async () => (await q("SELECT id FROM app.guest_relation ORDER BY id")).rows.map((r: { id: string }) => r.id);

beforeAll(async () => {
  [old, db] = await Promise.all([testDatabase(undefined, { migrated: false }), testDatabase()]);
  await migrate(old.pool, readMigrations().filter((m) => m.id < "0016_database_guests"));
  const run = (sql: string, params: unknown[] = []) => old.pool.query(sql, params);
  await seed(run);
  await run("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) VALUES ('g:d1', 'g', 'd1', 'w1', 'edit', 'Tasks', 'a'), ('g:r1', 'g', 'r1', 'w1', 'edit', 'r1', 'a')");
  await run("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) VALUES ('g:d2', 'g', 'd2', 'w1', 'view', 'Projects', 'b')");
  await run("INSERT INTO app.property_conflicts (id, workspace_id, property_id, author_id, source, language_version, base_rev) VALUES ('c1', 'w1', 'p_rel', 'g', '1', 1, 0)");
  applied = await migrate(old.pool);
}, 60_000);
afterAll(async () => {
  await Promise.all([old.drop(), db.drop()]);
});
beforeEach(async () => {
  await q("DELETE FROM app.workspace");
  await q(`DELETE FROM auth."user"`);
  await seed(q);
});

describe("positive", () => {
  it("applies 0016 on a database at 0015: guest rows take their kind, rows of databases go, and links and conflicts follow", async () => {
    // 0016 first, then any later migration.
    expect(applied[0]).toBe("0016_database_guests");
    const o = (sql: string) => old.pool.query(sql).then((r) => r.rows);
    expect(await o("SELECT id, kind FROM app.guest_page ORDER BY id")).toEqual([
      { id: "g:d1", kind: "database" },
      { id: "g:d2", kind: "database" },
    ]);
    expect(await o("SELECT id FROM app.guest_relation")).toEqual([{ id: "g:p_rel" }]);
    expect(await o("SELECT database_id, scope FROM app.property_conflicts")).toEqual([{ database_id: "d1", scope: "workspace" }]);
  });

  it("keeps a guest's relation once they can read both its databases, and only then", async () => {
    await guestRow("g", "d1");
    expect(await relations()).toEqual([]);
    await guestRow("g", "d2");
    expect(await relations()).toEqual(["g:p_rel"]);
    // Another guest of the first database alone doesn't get it.
    await guestRow("h", "d1");
    expect(await relations()).toEqual(["g:p_rel"]);
    // A relation made later, between two databases the guest can read.
    await q("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ('p_back', 'd2', 'w1', 'workspace', 'b', $1)", [relation("p_back", "d1")]);
    // h reads only the first database, so the second relation isn't theirs either.
    expect(await relations()).toEqual(["g:p_back", "g:p_rel"]);
  });

  it("gives a lost formula edit its database and section, and moves them with the database", async () => {
    await q("INSERT INTO app.property_conflicts (id, workspace_id, property_id, author_id, source, language_version, base_rev, database_id, scope) VALUES ('c1', 'w1', 'p_rel', 'g', '1', 1, 0, 'd2', 'private')");
    expect((await q("SELECT database_id, scope, owner_id FROM app.property_conflicts")).rows).toEqual([{ database_id: "d1", scope: "workspace", owner_id: null }]);
    await q("UPDATE app.page SET scope = 'private', owner_id = 'g' WHERE id = 'd1'");
    expect((await q("SELECT scope FROM app.property_conflicts")).rows).toEqual([{ scope: "private" }]);
  });
});

describe("negative", () => {
  it("takes a guest's relation away when they lose either database, or it stops being a relation", async () => {
    await guestRow("g", "d1");
    await guestRow("g", "d2");
    await q("DELETE FROM app.guest_page WHERE id = 'g:d2'");
    expect(await relations()).toEqual([]);
    await guestRow("g", "d2");
    expect(await relations()).toEqual(["g:p_rel"]);
    await q("UPDATE app.database_property SET property = $1 WHERE id = 'p_rel'", [relation("p_rel", "d2", "text")]);
    expect(await relations()).toEqual([]);
  });

  it("ignores the kind a writer sends for a guest row, and refuses a lost edit to a property that doesn't exist", async () => {
    await guestRow("g", "d1", "page");
    await q("UPDATE app.guest_page SET kind = 'row' WHERE id = 'g:d1'");
    expect((await q("SELECT kind FROM app.guest_page")).rows).toEqual([{ kind: "database" }]);
    await expect(q("INSERT INTO app.property_conflicts (id, workspace_id, property_id, author_id, source, language_version, base_rev) VALUES ('c', 'w1', 'p_none', 'g', '1', 1, 0)")).rejects.toThrow(
      "property p_none not found",
    );
  });
});

describe("edge cases", () => {
  it("follows a relation whose target changes, and one deleted for good", async () => {
    await guestRow("g", "d1");
    await guestRow("g", "d2");
    await q("UPDATE app.database_property SET property = $1 WHERE id = 'p_rel'", [relation("p_rel", "d1")]);
    expect(await relations()).toEqual(["g:p_rel"]);
    await q("DELETE FROM app.database_property WHERE id = 'p_rel'");
    expect(await relations()).toEqual([]);
  });

  it("refreshes guests in bulk, leaves unchanged rows alone, and does nothing for guests of plain pages", async () => {
    await q("INSERT INTO app.page (id, workspace_id, sort_key, title) VALUES ('plain', 'w1', 'c', 'Notes')");
    await q(
      "INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) VALUES ('g:d1', 'g', 'd1', 'w1', 'view', 't', 'a'), ('g:d2', 'g', 'd2', 'w1', 'view', 't', 'b'), ('h:plain', 'h', 'plain', 'w1', 'view', 't', 'c')",
    );
    expect(await relations()).toEqual(["g:p_rel"]);
    const before = (await q("SELECT xmin::text FROM app.guest_relation")).rows;
    await q("SELECT app.refresh_guest_relations(ARRAY['g'])");
    expect((await q("SELECT xmin::text FROM app.guest_relation")).rows).toEqual(before);
    await q("SELECT app.refresh_guest_relations(ARRAY[]::text[])");
    expect(await relations()).toEqual(["g:p_rel"]);
  });

  it("removes a guest's relations with the workspace or the person", async () => {
    await guestRow("g", "d1");
    await guestRow("g", "d2");
    await q(`DELETE FROM auth."user" WHERE id = 'g'`);
    expect(await relations()).toEqual([]);
  });
});
