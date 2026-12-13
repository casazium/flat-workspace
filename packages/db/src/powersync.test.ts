import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migrations 0007 (M2 PR 9a) and 0008 (PR 12a): what PowerSync may read, and the flag that keeps a removed member's
 * Private pages off their devices. apps/server's powersync.test.ts checks the streams against the real service.
 */

const SYNCED = [
  "app.comment",
  "app.comment_thread",
  "app.database_property",
  "app.database_view",
  "app.favorite",
  "app.formula_definition",
  "app.formula_graph_status",
  "app.guest_comment",
  "app.guest_comment_thread",
  "app.guest_page",
  "app.guest_relation",
  "app.legacy_member",
  "app.notification",
  "app.notification_setting",
  "app.page",
  "app.page_link",
  "app.page_share",
  "app.profile",
  "app.property_conflicts",
  "app.relation_edge",
  "app.row_values",
  "app.workspace",
  "app.workspace_member",
];

let db: TestDatabase;
beforeAll(async () => {
  db = await testDatabase();
  await db.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  await db.pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u1', 'U', 'u1@example.test', true), ('u2', 'V', 'u2@example.test', true)`);
  await db.pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w1', 'u1', 'member'), ('w2', 'u1', 'member'), ('w1', 'u2', 'member')");
});
afterAll(async () => {
  await db.drop();
});

const privatePage = (id: string, owner: string, workspace = "w1", parent: string | null = null) =>
  db.pool.query("INSERT INTO app.page (id, workspace_id, parent_id, sort_key, scope, owner_id) VALUES ($1, $2, $3, 'a', 'private', $4)", [id, workspace, parent, owner]);
/** Each page's row version: a page the triggers merely rewrote would be a change PowerSync replicates to devices. */
const versions = async (ids: string[]) =>
  Object.fromEntries((await db.pool.query<{ id: string; v: string }>("SELECT id, xmin::text AS v FROM app.page WHERE id = ANY($1)", [ids])).rows.map((r) => [r.id, r.v]));
const removed = async (ids: string[]) =>
  Object.fromEntries((await db.pool.query<{ id: string; owner_removed: boolean }>("SELECT id, owner_removed FROM app.page WHERE id = ANY($1)", [ids])).rows.map((r) => [r.id, r.owner_removed]));

describe("positive", () => {
  it("publishes exactly the synced tables, and lets PowerSync's role read them", async () => {
    const tables = await db.pool.query<{ name: string }>("SELECT schemaname || '.' || tablename AS name FROM pg_publication_tables WHERE pubname = 'powersync' ORDER BY 1");
    expect(tables.rows.map((r) => r.name)).toEqual(SYNCED);
    for (const table of SYNCED) {
      expect((await db.pool.query<{ ok: boolean }>("SELECT has_table_privilege('powersync_role', $1, 'SELECT') AS ok", [table])).rows[0]!.ok).toBe(true);
    }
    expect((await db.pool.query<{ rolreplication: boolean }>("SELECT rolreplication FROM pg_roles WHERE rolname = 'powersync_role'")).rows[0]!.rolreplication).toBe(true);
  });

  it("marks a member's Private pages when they are removed, and clears the mark when they come back", async () => {
    await privatePage("p1", "u1");
    await privatePage("p2", "u1", "w1", "p1");
    expect(await removed(["p1", "p2"])).toEqual({ p1: false, p2: false });
    await db.pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = 'w1' AND user_id = 'u1'");
    expect(await removed(["p1", "p2"])).toEqual({ p1: true, p2: true });
    await db.pool.query("UPDATE app.workspace_member SET removed_at = NULL WHERE workspace_id = 'w1' AND user_id = 'u1'");
    expect(await removed(["p1", "p2"])).toEqual({ p1: false, p2: false });
  });
});

describe("negative", () => {
  it("publishes nothing from the auth schema, and gives PowerSync's role nothing else", async () => {
    const auth = await db.pool.query("SELECT 1 FROM pg_publication_tables WHERE pubname = 'powersync' AND schemaname = 'auth'");
    expect(auth.rowCount).toBe(0);
    for (const table of ["auth.user", "auth.session", "auth.account", "app.invite", "app.write_ledger", "app.page_link_token", "app.code_request"]) {
      expect((await db.pool.query<{ ok: boolean }>("SELECT has_table_privilege('powersync_role', $1, 'SELECT') AS ok", [table])).rows[0]!.ok).toBe(false);
    }
    expect((await db.pool.query<{ ok: boolean }>("SELECT has_table_privilege('powersync_role', 'app.page', 'UPDATE') AS ok")).rows[0]!.ok).toBe(false);
    // Links' token hashes are in a table of their own, neither published nor readable by PowerSync (migration 0008).
    expect((await db.pool.query<{ ok: boolean }>("SELECT has_table_privilege('powersync_role', 'app.page_link_token', 'SELECT') AS ok")).rows[0]!.ok).toBe(false);
    expect((await db.pool.query("SELECT 1 FROM pg_publication_tables WHERE pubname = 'powersync' AND tablename = 'page_link_token'")).rowCount).toBe(0);
  });

  it("keeps the mark off other people's pages, other workspaces and workspace pages", async () => {
    await privatePage("p3", "u2");
    await privatePage("p4", "u1", "w2");
    await db.pool.query("INSERT INTO app.page (id, workspace_id, sort_key, created_by) VALUES ('p5', 'w1', 'a', 'u1')");
    const before = await versions(["p3", "p4", "p5"]);
    await db.pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = 'w1' AND user_id = 'u1'");
    expect(await removed(["p3", "p4", "p5"])).toEqual({ p3: false, p4: false, p5: false });
    expect(await versions(["p3", "p4", "p5"])).toEqual(before);
    // A writer can't clear the mark by hand while the owner is still removed.
    await db.pool.query("UPDATE app.page SET owner_removed = false WHERE id = 'p1'");
    expect(await removed(["p1"])).toEqual({ p1: true });
    await db.pool.query("UPDATE app.workspace_member SET removed_at = NULL WHERE workspace_id = 'w1' AND user_id = 'u1'");
  });
});

describe("edge cases", () => {
  it("marks a Private page made or moved for an owner who is already removed, and unmarks one moved back into the workspace", async () => {
    await db.pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = 'w1' AND user_id = 'u2'");
    await privatePage("p6", "u2");
    expect(await removed(["p6"])).toEqual({ p6: true });
    await db.pool.query("UPDATE app.page SET scope = 'workspace', owner_id = NULL WHERE id = 'p6'");
    expect(await removed(["p6"])).toEqual({ p6: false });
    await db.pool.query("UPDATE app.page SET scope = 'private', owner_id = 'u2' WHERE id = 'p6'");
    expect(await removed(["p6"])).toEqual({ p6: true });
  });

  it("leaves pages alone when a membership changes in another way, and on a removal repeated", async () => {
    await db.pool.query("UPDATE app.workspace_member SET role = 'guest' WHERE workspace_id = 'w1' AND user_id = 'u1'");
    expect(await removed(["p1", "p2"])).toEqual({ p1: false, p2: false });
    const unchanged = await versions(["p1", "p2"]);
    await db.pool.query("UPDATE app.workspace_member SET role = 'member' WHERE workspace_id = 'w1' AND user_id = 'u1'");
    expect(await versions(["p1", "p2"])).toEqual(unchanged);
    await db.pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = 'w1' AND user_id = 'u1'");
    const marked = await versions(["p1", "p2"]);
    await db.pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE workspace_id = 'w1' AND user_id = 'u1'");
    expect(await removed(["p1", "p2"])).toEqual({ p1: true, p2: true });
    expect(await versions(["p1", "p2"])).toEqual(marked);
  });
});
