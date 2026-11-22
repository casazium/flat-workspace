import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, DEFAULT_DATABASE_URL, databaseUrl, insertRows, rowsVisibleTo, seed } from "./db.ts";
import { generateRows, openHighPriority } from "./seed.ts";

// Integration tests: need the spike's Postgres (`pnpm db:up` locally; CI starts its own container).
let client: pg.Client;
beforeAll(async () => {
  client = await connect();
});
afterAll(async () => {
  await client.end();
});
const count = async (sql: string) => Number((await client.query<{ n: string }>(sql)).rows[0]?.n);

describe("databaseUrl", () => {
  describe("positive", () => {
    it("defaults to the local spike database and honors DATABASE_URL", () => {
      expect(databaseUrl({})).toBe(DEFAULT_DATABASE_URL);
      expect(databaseUrl({ DATABASE_URL: "postgres://x/y" })).toBe("postgres://x/y");
    });
  });

  describe("negative", () => {
    it("fails to connect to a database that isn't there", async () => {
      await expect(connect("postgres://spike:wrong@127.0.0.1:1/app")).rejects.toThrow();
    });
  });

  describe("edge cases", () => {
    it("treats an empty DATABASE_URL as set (callers must not export an empty one)", () => {
      expect(databaseUrl({ DATABASE_URL: "" })).toBe("");
    });
  });
});

describe("seed", () => {
  describe("positive", () => {
    it("loads the fixed world: 10,000 rows in ws-a and 2,000 in ws-b", async () => {
      expect(await seed(client)).toEqual({ rowsA: 10_000, rowsB: 2_000 });
      expect(await count("SELECT count(*) AS n FROM db_row WHERE workspace_id = 'ws-a'")).toBe(10_000);
      expect(await count("SELECT count(*) AS n FROM db_row WHERE workspace_id = 'ws-b'")).toBe(2_000);
      expect(await count("SELECT count(*) AS n FROM member")).toBe(3);
    });

    it("stores rows exactly as generated, so Postgres agrees with the reference query", async () => {
      await seed(client, { rowsA: 1_000, rowsB: 10 });
      const generated = generateRows({ workspaceId: "ws-a", databaseId: "db-a", count: 1_000, assignees: ["alice", "bob"] });
      const stored = (await rowsVisibleTo(client, "alice")).filter((r) => r.workspace_id === "ws-a");
      expect(openHighPriority(stored).map((r) => r.id)).toEqual(openHighPriority(generated).map((r) => r.id));
    });

    it("is repeatable: seeding twice leaves the same counts", async () => {
      await seed(client, { rowsA: 100, rowsB: 10 });
      await seed(client, { rowsA: 100, rowsB: 10 });
      expect(await count("SELECT count(*) AS n FROM db_row")).toBe(110);
    });
  });

  describe("negative", () => {
    it("rolls back completely when an insert fails, leaving the previous data", async () => {
      await seed(client, { rowsA: 50, rowsB: 5 });
      await expect(seed(client, { rowsA: 50, rowsB: -1 })).rejects.toThrow(RangeError);
      expect(await count("SELECT count(*) AS n FROM db_row")).toBe(55);
    });

    it("lets the database reject values the generator would never produce", async () => {
      const bad = { ...generateRows({ workspaceId: "ws-a", databaseId: "db-x", count: 1, assignees: ["alice"] })[0]!, status: "lost" as never };
      await expect(insertRows(client, [bad])).rejects.toThrow(/check constraint/);
    });

    it("rejects a non-positive batch size", async () => {
      await expect(insertRows(client, [], 0)).rejects.toThrow(RangeError);
    });
  });

  describe("edge cases", () => {
    it("seeds empty workspaces", async () => {
      expect(await seed(client, { rowsA: 0, rowsB: 0 })).toEqual({ rowsA: 0, rowsB: 0 });
      expect(await count("SELECT count(*) AS n FROM db_row")).toBe(0);
      expect(await count("SELECT count(*) AS n FROM workspace")).toBe(2);
    });

    it("inserts across batch boundaries without losing or duplicating rows", async () => {
      await seed(client, { rowsA: 0, rowsB: 0 });
      const rows = generateRows({ workspaceId: "ws-a", databaseId: "db-a", count: 10, assignees: ["alice"] });
      expect(await insertRows(client, rows, 3)).toBe(10);
      expect(await count("SELECT count(DISTINCT id) AS n FROM db_row")).toBe(10);
    });

    it("stores null due dates and assignees as NULL", async () => {
      await seed(client, { rowsA: 2_000, rowsB: 0 });
      expect(await count("SELECT count(*) AS n FROM db_row WHERE due_date IS NULL")).toBeGreaterThan(0);
      expect(await count("SELECT count(*) AS n FROM db_row WHERE assignee IS NULL")).toBeGreaterThan(0);
    });
  });
});

describe("rowsVisibleTo", () => {
  beforeAll(async () => {
    await seed(client, { rowsA: 300, rowsB: 40 });
  });

  describe("positive", () => {
    it("gives ws-a members exactly ws-a's rows", async () => {
      const rows = await rowsVisibleTo(client, "bob");
      expect(rows).toHaveLength(300);
      expect(new Set(rows.map((r) => r.workspace_id))).toEqual(new Set(["ws-a"]));
    });

    it("gives carol exactly ws-b's rows", async () => {
      expect(await rowsVisibleTo(client, "carol")).toHaveLength(40);
    });
  });

  describe("negative", () => {
    it("gives a non-member nothing", async () => {
      expect(await rowsVisibleTo(client, "mallory")).toEqual([]);
    });
  });

  describe("edge cases", () => {
    it("treats user ids literally (no SQL injection, no case folding)", async () => {
      expect(await rowsVisibleTo(client, "' OR '1'='1")).toEqual([]);
      expect(await rowsVisibleTo(client, "ALICE")).toEqual([]);
    });

    it("returns dates as YYYY-MM-DD strings, matching the generator", async () => {
      const dated = (await rowsVisibleTo(client, "alice")).find((r) => r.due_date !== null);
      expect(dated?.due_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });
  });
});
