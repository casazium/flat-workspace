import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate, readMigrations } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Migration 0011 (M2 PR 13b): M1's members copied to app.legacy_member, with an optional link to an account, and
 * published for PowerSync. A database stopped before 0011 holds M1 members, as staging does. It stops again after
 * 0011, with app.member still there; m1-tables.test.ts covers 0012, which drops it.
 */

let db: TestDatabase;
const CREATED = "2026-01-02T03:04:05.000Z";
beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
  await migrate(
    db.pool,
    readMigrations().filter((m) => m.id < "0011"),
  );
  await db.pool.query(
    "INSERT INTO app.workspace (id, name) VALUES ('w1', 'One'), ('w2', 'Two')",
  );
  await db.pool.query(
    `INSERT INTO app.member (id, workspace_id, name, created_at) VALUES
       ('u_ada', 'w1', 'Ada', $1), ('u_zoe', 'w1', 'Zoë 李', $1), ('u_long', 'w2', $2, $1)`,
    [CREATED, "n".repeat(100)],
  );
  expect(await migrate(db.pool, readMigrations().filter((m) => m.id < "0012"))).toEqual(["0011_legacy_members"]);
  await db.pool.query(
    `INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('a1', '', 'a1@example.test', true)`,
  );
});
afterAll(async () => {
  await db.drop();
});

const rows = async () =>
  (
    await db.pool.query(
      "SELECT id, workspace_id, name, account_id, created_at FROM app.legacy_member ORDER BY id",
    )
  ).rows.map((r) => ({
    ...r,
    created_at: (r.created_at as Date).toISOString(),
  }));

describe("positive", () => {
  it("copies every M1 member with its id, workspace, name and creation time, linked to no account", async () => {
    expect(await rows()).toEqual([
      {
        id: "u_ada",
        workspace_id: "w1",
        name: "Ada",
        account_id: null,
        created_at: CREATED,
      },
      {
        id: "u_long",
        workspace_id: "w2",
        name: "n".repeat(100),
        account_id: null,
        created_at: CREATED,
      },
      {
        id: "u_zoe",
        workspace_id: "w1",
        name: "Zoë 李",
        account_id: null,
        created_at: CREATED,
      },
    ]);
  });

  it("publishes the table to PowerSync and lets its role read it", async () => {
    const published = await db.pool.query(
      "SELECT 1 FROM pg_publication_tables WHERE pubname = 'powersync' AND schemaname = 'app' AND tablename = 'legacy_member'",
    );
    expect(published.rowCount).toBe(1);
    expect(
      (
        await db.pool.query<{ ok: boolean }>(
          "SELECT has_table_privilege('powersync_role', 'app.legacy_member', 'SELECT') AS ok",
        )
      ).rows[0]!.ok,
    ).toBe(true);
    expect(
      (
        await db.pool.query<{ ok: boolean }>(
          "SELECT has_table_privilege('powersync_role', 'app.legacy_member', 'UPDATE') AS ok",
        )
      ).rows[0]!.ok,
    ).toBe(false);
  });

  it("links a member to an account", async () => {
    await db.pool.query(
      "UPDATE app.legacy_member SET account_id = 'a1' WHERE id = 'u_ada'",
    );
    expect((await rows()).find((r) => r.id === "u_ada")!.account_id).toBe("a1");
  });
});

describe("negative", () => {
  it("refuses a link to an account that doesn't exist, a blank or too long name, and an unknown workspace", async () => {
    await expect(
      db.pool.query(
        "UPDATE app.legacy_member SET account_id = 'nobody' WHERE id = 'u_zoe'",
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      db.pool.query(
        "INSERT INTO app.legacy_member (id, workspace_id, name) VALUES ('x1', 'w1', '   ')",
      ),
    ).rejects.toThrow(/check/);
    await expect(
      db.pool.query(
        "INSERT INTO app.legacy_member (id, workspace_id, name) VALUES ('x2', 'w1', $1)",
        ["n".repeat(101)],
      ),
    ).rejects.toThrow(/check/);
    await expect(
      db.pool.query(
        "INSERT INTO app.legacy_member (id, workspace_id, name) VALUES ('x3', 'w_none', 'X')",
      ),
    ).rejects.toThrow(/foreign key/);
    await expect(
      db.pool.query(
        "INSERT INTO app.legacy_member (id, workspace_id, name) VALUES ('has space', 'w1', 'X')",
      ),
    ).rejects.toThrow(/check/);
  });

  it("leaves app.member as it was, for 0012 to drop", async () => {
    expect(
      (await db.pool.query("SELECT count(*)::int AS n FROM app.member")).rows[0]
        .n,
    ).toBe(3);
  });
});

describe("edge cases", () => {
  it("unlinks a member when their account is deleted, and drops members with their workspace", async () => {
    await db.pool.query(
      `INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ('a2', '', 'a2@example.test', true)`,
    );
    await db.pool.query(
      "UPDATE app.legacy_member SET account_id = 'a2' WHERE id = 'u_zoe'",
    );
    await db.pool.query(`DELETE FROM auth."user" WHERE id = 'a2'`);
    expect((await rows()).find((r) => r.id === "u_zoe")!.account_id).toBeNull();
    await db.pool.query("DELETE FROM app.workspace WHERE id = 'w2'");
    expect((await rows()).map((r) => r.id)).toEqual(["u_ada", "u_zoe"]);
  });

  it("copies nothing into a database without M1 members", async () => {
    const empty = await testDatabase();
    try {
      expect(
        (
          await empty.pool.query(
            "SELECT count(*)::int AS n FROM app.legacy_member",
          )
        ).rows[0].n,
      ).toBe(0);
    } finally {
      await empty.drop();
    }
  });
});
