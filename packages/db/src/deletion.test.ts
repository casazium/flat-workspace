import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0038 (M7 PR 4, decision 0092), run over a database that already has workspaces, removed members and a
 * formula conflict: a workspace's deletion and who deleted it, why a membership was removed, and a conflict that
 * outlives its author's account.
 */

let db: TestDatabase;
const q = (sql: string, params: unknown[] = []) => db.pool.query(sql, params);

beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
  await migrate(db.pool, readMigrations().filter((m) => m.id < "0038"));
  await q("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
  for (const u of ["u1", "u2", "u3"]) await q(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $1, $1 || '@example.test', true)`, [u]);
  await q("INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES ('w1', 'u1', 'owner', NULL), ('w1', 'u2', 'member', now())");
  await q("INSERT INTO app.page (id, workspace_id, sort_key, kind) VALUES ('d1', 'w1', 'a', 'database')");
  await q("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ('p1', 'd1', 'w1', 'workspace', 'a', '{}')");
  await q("INSERT INTO app.property_conflicts (id, workspace_id, property_id, author_id, source, language_version, base_rev) VALUES ('i:1', 'w1', 'p1', 'u3', '1', 1, 0)");
  expect(await migrate(db.pool, readMigrations().filter((m) => m.id < "0039"))).toEqual(["0038_deletion"]);
});
afterAll(() => db.drop());

describe("positive", () => {
  it("leaves every workspace live and every removal without a reason", async () => {
    expect((await q("SELECT deleted_at, deleted_by FROM app.workspace")).rows).toEqual([{ deleted_at: null, deleted_by: null }]);
    expect((await q("SELECT user_id, removed_at IS NOT NULL AS removed, removed_reason FROM app.workspace_member ORDER BY user_id")).rows).toEqual([
      { user_id: "u1", removed: false, removed_reason: null },
      { user_id: "u2", removed: true, removed_reason: null },
    ]);
  });

  it("keeps a conflict when its author's account goes, without the author", async () => {
    await q(`DELETE FROM auth."user" WHERE id = 'u3'`);
    expect((await q("SELECT id, author_id FROM app.property_conflicts")).rows).toEqual([{ id: "i:1", author_id: null }]);
  });

  it("records a deletion, by whom, and the memberships it removed", async () => {
    await q("UPDATE app.workspace SET deleted_at = now(), deleted_by = 'u1' WHERE id = 'w1'");
    await q("UPDATE app.workspace_member SET removed_at = now(), removed_reason = 'workspace_deleted' WHERE user_id = 'u1'");
    expect((await q("SELECT count(*)::int AS n FROM app.workspace WHERE deleted_at IS NOT NULL")).rows).toEqual([{ n: 1 }]);
    await q("UPDATE app.workspace_member SET removed_at = NULL, removed_reason = NULL WHERE user_id = 'u1'");
    await q("UPDATE app.workspace SET deleted_at = NULL, deleted_by = NULL WHERE id = 'w1'");
  });
});

describe("negative", () => {
  it("refuses a reason other than the deletion's, a reason on a membership not removed, and a deleter without a deletion", async () => {
    await expect(q("UPDATE app.workspace_member SET removed_reason = 'left' WHERE user_id = 'u2'")).rejects.toThrow(/check constraint/);
    await expect(q("UPDATE app.workspace_member SET removed_reason = 'workspace_deleted' WHERE user_id = 'u1'")).rejects.toThrow(/workspace_member_reason/);
    await expect(q("UPDATE app.workspace SET deleted_by = 'u1' WHERE id = 'w1'")).rejects.toThrow(/check constraint/);
  });
});

describe("edge cases", () => {
  it("lets a deletion have no deleter (the operator), and a deleter whose account is gone", async () => {
    await q("UPDATE app.workspace SET deleted_at = now(), deleted_by = NULL WHERE id = 'w1'");
    await q("UPDATE app.workspace SET deleted_by = 'u_gone' WHERE id = 'w1'");
    expect((await q("SELECT deleted_by FROM app.workspace")).rows).toEqual([{ deleted_by: "u_gone" }]);
  });
});
