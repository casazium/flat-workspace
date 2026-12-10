import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0014 (decision 0044): a membership carries its person's name, so the streams read names from memberships
 * and a workspace costs one PowerSync parameter result, not one per member. Triggers keep the copy. `old` stops at
 * 0013 holding memberships, to show the backfill; `db` is fully migrated.
 */

const before = (id: string) => readMigrations().filter((m) => m.id < id);
let old: TestDatabase;
let db: TestDatabase;
let applied: string[];

async function seed(d: TestDatabase): Promise<void> {
  await d.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')");
  await d.pool.query(
    `INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES
       ('u1', '', 'u1@example.test', true), ('u2', '', 'u2@example.test', true), ('u3', '', 'u3@example.test', true)`,
  );
  await d.pool.query("INSERT INTO app.profile (user_id, name) VALUES ('u1', 'Ada'), ('u2', 'Bo')");
}

beforeAll(async () => {
  [old, db] = await Promise.all([testDatabase(undefined, { migrated: false }), testDatabase()]);
  await migrate(old.pool, before("0014"));
  await seed(old);
  // u3 has no profile yet.
  await old.pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ('w1', 'u1', 'owner'), ('w2', 'u1', 'member'), ('w1', 'u2', 'guest'), ('w1', 'u3', 'member')");
  applied = await migrate(old.pool);
  await seed(db);
});
afterAll(async () => {
  await Promise.all([old.drop(), db.drop()]);
});

const names = async (d: TestDatabase) =>
  (await d.pool.query<{ id: string; name: string | null }>("SELECT id, name FROM app.workspace_member ORDER BY id")).rows;
const join = (workspace: string, user: string, name?: string) =>
  name === undefined
    ? db.pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [workspace, user])
    : db.pool.query("INSERT INTO app.workspace_member (workspace_id, user_id, role, name) VALUES ($1, $2, 'member', $3)", [workspace, user, name]);
const reset = async () => {
  await db.pool.query("DELETE FROM app.workspace_member");
  await db.pool.query("DELETE FROM app.profile");
  await db.pool.query("INSERT INTO app.profile (user_id, name) VALUES ('u1', 'Ada'), ('u2', 'Bo')");
};

describe("positive", () => {
  it("applies 0014 on a database at 0013, and gives every membership its person's name", async () => {
    expect(applied).toEqual(readMigrations().filter((m) => m.id >= "0014").map((m) => m.id));
    expect(await names(old)).toEqual([
      { id: "u1:w1", name: "Ada" },
      { id: "u1:w2", name: "Ada" },
      { id: "u2:w1", name: "Bo" },
      { id: "u3:w1", name: null },
    ]);
  });

  it("gives a new membership its person's name without the writer naming it", async () => {
    await reset();
    await join("w1", "u1");
    expect(await names(db)).toEqual([{ id: "u1:w1", name: "Ada" }]);
  });

  it("copies a new name to every membership of the person, and no one else's", async () => {
    await reset();
    await join("w1", "u1");
    await join("w2", "u1");
    await join("w1", "u2");
    await db.pool.query("UPDATE app.profile SET name = 'Ada L.' WHERE user_id = 'u1'");
    expect(await names(db)).toEqual([
      { id: "u1:w1", name: "Ada L." },
      { id: "u1:w2", name: "Ada L." },
      { id: "u2:w1", name: "Bo" },
    ]);
  });
});

describe("negative", () => {
  it("ignores a name the writer gives a membership, on insert and on update", async () => {
    await reset();
    await join("w1", "u1", "Someone else");
    expect(await names(db)).toEqual([{ id: "u1:w1", name: "Ada" }]);
    await db.pool.query("UPDATE app.workspace_member SET name = 'Someone else' WHERE id = 'u1:w1'");
    expect(await names(db)).toEqual([{ id: "u1:w1", name: "Ada" }]);
  });

  it("leaves a membership without a name until its person has a profile, which the streams then skip", async () => {
    await reset();
    await join("w1", "u3");
    expect(await names(db)).toEqual([{ id: "u3:w1", name: null }]);
    await db.pool.query("INSERT INTO app.profile (user_id, name) VALUES ('u3', 'Cy')");
    expect(await names(db)).toEqual([{ id: "u3:w1", name: "Cy" }]);
  });

  it("refuses a membership of an account that doesn't exist, and leaves nothing behind", async () => {
    await reset();
    await expect(join("w1", "u_missing")).rejects.toThrow();
    expect(await names(db)).toEqual([]);
  });
});

describe("edge cases", () => {
  it("rewrites the copies when a profile is written unchanged, as compaction does", async () => {
    await reset();
    await join("w1", "u1");
    const version = async () => (await db.pool.query<{ xmin: string }>("SELECT xmin::text FROM app.workspace_member WHERE id = 'u1:w1'")).rows[0]!.xmin;
    const was = await version();
    await db.pool.query("UPDATE app.profile SET name = name WHERE user_id = 'u1'");
    expect(await version()).not.toBe(was);
    expect(await names(db)).toEqual([{ id: "u1:w1", name: "Ada" }]);
  });

  it("clears the copies when a profile goes, and moves them when a profile changes person", async () => {
    await reset();
    await join("w1", "u1");
    await join("w1", "u3");
    await db.pool.query("UPDATE app.profile SET user_id = 'u3' WHERE user_id = 'u1'");
    expect(await names(db)).toEqual([
      { id: "u1:w1", name: null },
      { id: "u3:w1", name: "Ada" },
    ]);
    await db.pool.query("DELETE FROM app.profile WHERE user_id = 'u3'");
    expect(await names(db)).toEqual([
      { id: "u1:w1", name: null },
      { id: "u3:w1", name: null },
    ]);
  });

  it("follows a membership moved to another person, and keeps names as written: Unicode, spaces and long ones", async () => {
    await reset();
    // The longest a profile allows: 100 characters (as Postgres counts them), with spaces around.
    const long = ` ${"Ünïcødé 名前 ".repeat(9)}`.padEnd(100, "é");
    expect([...long].length).toBe(100);
    await db.pool.query("UPDATE app.profile SET name = $1 WHERE user_id = 'u2'", [long]);
    await join("w1", "u1");
    await db.pool.query("UPDATE app.workspace_member SET user_id = 'u2' WHERE id = 'u1:w1'");
    expect(await names(db)).toEqual([{ id: "u2:w1", name: long }]);
  });

  it("keeps a removed member's copy current, though the streams don't send it", async () => {
    await reset();
    await join("w1", "u1");
    await db.pool.query("UPDATE app.workspace_member SET removed_at = now() WHERE id = 'u1:w1'");
    await db.pool.query("UPDATE app.profile SET name = 'Ada again' WHERE user_id = 'u1'");
    expect(await names(db)).toEqual([{ id: "u1:w1", name: "Ada again" }]);
  });

  it("applies once, and on a database with no memberships", async () => {
    expect(await migrate(old.pool)).toEqual([]);
    const empty = await testDatabase(undefined, { migrated: false });
    try {
      await migrate(empty.pool, before("0014"));
      expect(await migrate(empty.pool)).toEqual(readMigrations().filter((m) => m.id >= "0014").map((m) => m.id));
      expect((await empty.pool.query("SELECT count(*)::int AS n FROM app.workspace_member")).rows[0].n).toBe(0);
    } finally {
      await empty.drop();
    }
  });
});
