import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0010's rule on workspace ids: printable ASCII, no spaces, 1 to 200 characters, so every workspace can be
 * named in the `x-workspace-id` header. It holds for new and changed rows; a workspace made before it keeps its id.
 */

let db: TestDatabase;
// A database stopped before migration 0010, holding a workspace whose id breaks the rule.
let old: TestDatabase;
beforeAll(async () => {
  db = await testDatabase();
  old = await testDatabase(undefined, { migrated: false });
  await migrate(
    old.pool,
    readMigrations().filter((m) => m.id < "0010"),
  );
  await old.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w_café', 'Old')");
});
afterAll(async () => {
  await db.drop();
  await old.drop();
});

const add = (id: string) => db.pool.query("INSERT INTO app.workspace (id, name) VALUES ($1, 'W')", [id]);
const RULE = /workspace_id_ascii/;

describe("positive", () => {
  it("takes ids of letters, digits and ASCII punctuation, from ! to ~", async () => {
    for (const id of ["w_studio", "W-2026.12", "a!b~c", "ws:one/two"]) await add(id);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM app.workspace WHERE id = ANY($1)", [["w_studio", "W-2026.12", "a!b~c", "ws:one/two"]])).rows[0].n).toBe(4);
  });

  it("lets a workspace that follows the rule change, its switch included", async () => {
    await add("w_switch");
    await db.pool.query("UPDATE app.workspace SET links_enabled = false, name = 'Renamed' WHERE id = 'w_switch'");
    expect((await db.pool.query("SELECT name, links_enabled FROM app.workspace WHERE id = 'w_switch'")).rows[0]).toEqual({ name: "Renamed", links_enabled: false });
  });
});

describe("negative", () => {
  it("refuses ids with accents, other scripts, emoji, a space, or the DEL character", async () => {
    for (const id of ["café", "w_李", "w_🙂", "two words", "w\u007f", "w x"]) {
      await expect(add(id), id).rejects.toThrow(RULE);
    }
  });

  it("refuses renaming a workspace's id to one outside the rule", async () => {
    await add("w_rename");
    await expect(db.pool.query("UPDATE app.workspace SET id = 'w_é' WHERE id = 'w_rename'")).rejects.toThrow(RULE);
    expect((await db.pool.query("SELECT 1 FROM app.workspace WHERE id = 'w_rename'")).rowCount).toBe(1);
  });
});

describe("edge cases", () => {
  it("takes ids of 1 and 200 characters, and refuses the empty id and one of 201", async () => {
    await add("1");
    await add("x".repeat(200));
    await expect(add("")).rejects.toThrow();
    await expect(add("y".repeat(201))).rejects.toThrow();
  });

  it("keeps a workspace made before the rule, which no change to its row may then make", async () => {
    const applied = await migrate(old.pool);
    expect(applied[0]).toBe("0010_ascii_workspace_ids");
    expect(applied).toEqual(readMigrations().filter((m) => m.id >= "0010").map((m) => m.id));
    expect((await old.pool.query("SELECT name FROM app.workspace WHERE id = 'w_café'")).rows).toEqual([{ name: "Old" }]);
    // NOT VALID checks every row written from now on, so the old row can be read and deleted, not changed.
    await expect(old.pool.query("UPDATE app.workspace SET links_enabled = false WHERE id = 'w_café'")).rejects.toThrow(RULE);
    await old.pool.query("DELETE FROM app.workspace WHERE id = 'w_café'");
    await expect(old.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w_café', 'Again')")).rejects.toThrow(RULE);
  });
});
