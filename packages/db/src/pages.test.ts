import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0005's rules on the page tables (M2 PR 8a): the section columns agree with each other, scope_id follows
 * them, and the guest table's id is its key. apps/server's upload tests cover the writes; this covers what the
 * database refuses on its own, whoever writes.
 */

let db: TestDatabase;
beforeAll(async () => {
  db = await testDatabase();
  await db.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One')");
  await db.pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('u1', 'U', 'u1@example.test', true), ('u2', 'V', 'u2@example.test', true)`);
});
afterAll(async () => {
  await db.drop();
});

const page = (id: string, extra: Record<string, unknown> = {}) => {
  const cols = { id, workspace_id: "w1", sort_key: "a", ...extra };
  const names = Object.keys(cols);
  return db.pool.query(`INSERT INTO app.page (${names.join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING scope, scope_id, owner_id, created_by`, Object.values(cols));
};
const scopeOf = async (id: string) => (await db.pool.query("SELECT scope, scope_id, owner_id FROM app.page WHERE id = $1", [id])).rows[0];

describe("positive", () => {
  it("makes a page a workspace page keyed by its workspace unless told otherwise", async () => {
    const { rows } = await page("p1");
    expect(rows[0]).toEqual({ scope: "workspace", scope_id: "w1", owner_id: null, created_by: null });
  });

  it("keys a Private page by its owner, and follows a move between sections", async () => {
    await page("p2", { scope: "private", owner_id: "u1", created_by: "u1" });
    expect(await scopeOf("p2")).toEqual({ scope: "private", scope_id: "u1", owner_id: "u1" });
    await db.pool.query("UPDATE app.page SET scope = 'workspace', owner_id = NULL WHERE id = 'p2'");
    expect(await scopeOf("p2")).toEqual({ scope: "workspace", scope_id: "w1", owner_id: null });
  });

  it("stores shares and guest rows, and deletes them with their page", async () => {
    await page("p3");
    await db.pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('p3', 'u2', 'view')");
    await db.pool.query("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) VALUES ('u2:p3', 'u2', 'p3', 'w1', 'view', '', 'a')");
    await db.pool.query("DELETE FROM app.page WHERE id = 'p3'");
    expect((await db.pool.query("SELECT 1 FROM app.page_share WHERE page_id = 'p3' UNION ALL SELECT 1 FROM app.guest_page WHERE page_id = 'p3'")).rowCount).toBe(0);
  });
});

describe("negative", () => {
  it("refuses a Private page without an owner, and a workspace page with one", async () => {
    await expect(page("n1", { scope: "private" })).rejects.toThrow(/page_owner/);
    await expect(page("n2", { owner_id: "u1" })).rejects.toThrow(/page_owner/);
  });

  it("refuses a section that doesn't exist and a creator who isn't an account", async () => {
    await expect(page("n3", { scope: "team" })).rejects.toThrow(/check/);
    await expect(page("n4", { created_by: "nobody" })).rejects.toThrow(/foreign key/);
  });

  it("refuses a guest row whose id isn't its key, and a share level that doesn't exist", async () => {
    await page("n5");
    await expect(
      db.pool.query("INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, sort_key) VALUES ('u2:other', 'u2', 'n5', 'w1', 'view', '', 'a')"),
    ).rejects.toThrow(/check/);
    await expect(db.pool.query("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('n5', 'u2', 'admin')")).rejects.toThrow(/check/);
  });

  it("refuses a ledger row without a proper hash", async () => {
    await expect(db.pool.query("INSERT INTO app.write_ledger (user_id, install_id, op_id, hash, status) VALUES ('u1', 'i', 'o', 'nope', 'applied')")).rejects.toThrow(/check/);
  });
});

describe("edge cases", () => {
  it("overrides a scope_id a writer sets by hand", async () => {
    await page("e1", { scope_id: "elsewhere" });
    expect(await scopeOf("e1")).toEqual({ scope: "workspace", scope_id: "w1", owner_id: null });
    await db.pool.query("UPDATE app.page SET scope_id = 'elsewhere' WHERE id = 'e1'");
    expect((await scopeOf("e1")).scope_id).toBe("w1");
  });

  it("keeps a page whose creator's account is deleted, without a creator", async () => {
    await db.pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('gone', 'G', 'gone@example.test', true)`);
    await page("e2", { created_by: "gone" });
    await db.pool.query(`DELETE FROM auth."user" WHERE id = 'gone'`);
    expect((await db.pool.query("SELECT created_by FROM app.page WHERE id = 'e2'")).rows[0]).toEqual({ created_by: null });
  });

  it("deletes a Private page with its owner's account", async () => {
    await db.pool.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('leaver', 'L', 'leaver@example.test', true)`);
    await page("e3", { scope: "private", owner_id: "leaver" });
    await db.pool.query(`DELETE FROM auth."user" WHERE id = 'leaver'`);
    expect(await scopeOf("e3")).toBeUndefined();
  });
});
