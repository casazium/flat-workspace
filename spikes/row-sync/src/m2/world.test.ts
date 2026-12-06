import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { connect, databaseUrl, seed } from "../db.ts";
import { insertTree, resetPages, underLock } from "./world.ts";

let db: pg.Client;
let pool: pg.Pool;
beforeAll(async () => {
  db = await connect();
  pool = new pg.Pool({ connectionString: databaseUrl(), max: 2 });
  await seed(db, { rowsA: 0, rowsB: 0 });
});
afterAll(async () => {
  await pool.end();
  await db.end();
});
beforeEach(() => resetPages(db));

describe("positive", () => {
  it("builds a tree with the given fanout under an optional parent", async () => {
    await insertTree(db, { workspaceId: "ws-a", prefix: "r", count: 1 });
    expect(await insertTree(db, { workspaceId: "ws-a", prefix: "t", count: 7, fanout: 2, parentId: "r-0" })).toBe("t-0");
    const { rows } = await db.query("SELECT id, parent_id FROM page WHERE id LIKE 't-%' ORDER BY id");
    expect(rows.map((r) => [r.id, r.parent_id])).toEqual([
      ["t-0", "r-0"],
      ["t-1", "t-0"],
      ["t-2", "t-0"],
      ["t-3", "t-1"],
      ["t-4", "t-1"],
      ["t-5", "t-2"],
      ["t-6", "t-2"],
    ]);
  });

  it("commits what runs under the workspace lock", async () => {
    await underLock(pool, "ws-a", (tx) => insertTree(tx, { workspaceId: "ws-a", prefix: "l", count: 2 }));
    expect((await db.query("SELECT 1 FROM page WHERE id LIKE 'l-%'")).rowCount).toBe(2);
  });
});

describe("negative", () => {
  it.each([
    [{ count: 0 }, "count must be a positive integer"],
    [{ count: 1.5 }, "count must be a positive integer"],
    [{ count: 2, fanout: 0 }, "fanout must be a positive integer"],
    [{ count: 1, scope: "private" as const }, "private pages need an owner"],
    [{ count: 1, ownerId: "bob" }, "private pages need an owner"],
  ])("refuses %j", async (opts, message) => {
    await expect(insertTree(db, { workspaceId: "ws-a", prefix: "n", ...opts })).rejects.toThrow(message);
  });

  it("rolls back what ran under the lock when it throws", async () => {
    await expect(
      underLock(pool, "ws-a", async (tx) => {
        await insertTree(tx, { workspaceId: "ws-a", prefix: "rb", count: 1 });
        throw new Error("stop");
      }),
    ).rejects.toThrow("stop");
    expect((await db.query("SELECT 1 FROM page WHERE id = 'rb-0'")).rowCount).toBe(0);
  });
});

describe("edge cases", () => {
  it("resets to spike B's world: extra workspaces and members go, roles come back", async () => {
    await db.query("INSERT INTO workspace (id, name) VALUES ('extra', 'x')");
    await db.query("UPDATE member SET role = 'guest' WHERE user_id = 'bob'");
    await resetPages(db);
    expect((await db.query("SELECT id FROM workspace ORDER BY id")).rows.map((r) => r.id)).toEqual(["ws-a", "ws-b"]);
    expect((await db.query("SELECT role FROM member WHERE user_id = 'bob'")).rows).toEqual([{ role: "member" }]);
  });

  it("builds a one-page tree and a chain (fanout 1)", async () => {
    await insertTree(db, { workspaceId: "ws-a", prefix: "c", count: 3, fanout: 1 });
    const { rows } = await db.query("SELECT id, parent_id FROM page ORDER BY id");
    expect(rows.map((r) => r.parent_id)).toEqual([null, "c-0", "c-1"]);
  });
});
