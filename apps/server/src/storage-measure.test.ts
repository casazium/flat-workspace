import { newPool } from "@workspace/db";
import { testDatabase, type TestDatabase } from "@workspace/db/testing";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { measureBuckets } from "./compaction.ts";

/**
 * The measure of PowerSync's storage, signed in as a deployment does: as the storage role, which plans without hash
 * joins (decision 0209). The measure needs one. Against tables of our own here, with the columns it reads;
 * compaction.test.ts runs it against PowerSync's.
 */

let db: TestDatabase;
let storage: pg.Pool;
/** What the connection would plan with, each time the measure's long query was sent. */
let plannedWith: string[] = [];
const hashJoins = async (on: pg.Pool | pg.PoolClient) => (await on.query<{ enable_hashjoin: string }>("SHOW enable_hashjoin")).rows[0]!.enable_hashjoin;

beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
  await db.pool.query(`
    CREATE SCHEMA powersync;
    CREATE TABLE powersync.sync_rules (id int PRIMARY KEY, state text NOT NULL);
    CREATE TABLE powersync.bucket_data (group_id int, bucket_name text, op_id bigint, op text, table_name text, row_id text, PRIMARY KEY (group_id, bucket_name, op_id));
  `);
  const url = new URL(db.url);
  url.searchParams.set("options", "-c enable_hashjoin=off -c enable_mergejoin=off -c jit=off");
  // One connection, so that what one measure leaves behind is what the next finds.
  storage = newPool(url.toString(), 1);
  const connect = storage.connect.bind(storage) as () => Promise<pg.PoolClient>;
  storage.connect = (async (...args: unknown[]) => {
    if (args.length > 0) return (connect as (...a: unknown[]) => unknown)(...args);
    const client = await connect();
    const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
    client.query = (async (...a: unknown[]) => {
      if (String(a[0]).startsWith("WITH ops")) plannedWith.push(((await query("SHOW enable_hashjoin")) as pg.QueryResult<{ enable_hashjoin: string }>).rows[0]!.enable_hashjoin);
      return query(...a);
    }) as unknown as typeof client.query;
    const release = client.release.bind(client);
    client.release = (error) => {
      delete (client as Partial<pg.PoolClient>).query;
      delete (client as Partial<pg.PoolClient>).release;
      release(error);
    };
    return client;
  }) as typeof storage.connect;
});
afterAll(async () => {
  await storage.end();
  await db.drop();
});
beforeEach(async () => {
  plannedWith = [];
  await db.pool.query("TRUNCATE powersync.sync_rules, powersync.bucket_data");
  await db.pool.query("INSERT INTO powersync.sync_rules VALUES (1, 'STOP'), (2, 'ACTIVE')");
});
const put = (rows: string) => db.pool.query(`INSERT INTO powersync.bucket_data ${rows}`);

describe("positive", () => {
  it("joins by hash, whatever the role plans with, and counts each bucket", async () => {
    await put("VALUES (2,'a',1,'PUT','page','x'), (2,'a',2,'PUT','page','y'), (2,'a',3,'PUT','page','y'), (2,'b',4,'PUT','page','z'), (2,'b',5,'REMOVE','page','z'), (1,'old',6,'PUT','page','x')");
    expect(await measureBuckets(storage)).toEqual([
      { bucket: "a", operations: 3, liveRows: 2, stuck: 1 },
      { bucket: "b", operations: 2, liveRows: 0, stuck: 0 },
    ]);
    expect(plannedWith).toEqual(["on"]);
  });
});

describe("negative", () => {
  it("passes a failure on, and leaves the connection as it was", async () => {
    await put("VALUES (2,'a',1,'PUT','page','x')");
    await db.pool.query("ALTER TABLE powersync.bucket_data RENAME COLUMN op TO moved");
    try {
      await expect(measureBuckets(storage)).rejects.toThrow('column "op" does not exist');
      expect(await hashJoins(storage)).toBe("off");
    } finally {
      await db.pool.query("ALTER TABLE powersync.bucket_data RENAME COLUMN moved TO op");
    }
    expect(await measureBuckets(storage)).toEqual([{ bucket: "a", operations: 1, liveRows: 1, stuck: 0 }]);
  });
});

describe("edge cases", () => {
  it("gives the role's own plans back after each measure", async () => {
    await put("VALUES (2,'a',1,'PUT','page','x')");
    for (let i = 0; i < 2; i++) {
      await measureBuckets(storage, ["a"]);
      expect(await hashJoins(storage)).toBe("off");
    }
    expect(plannedWith).toEqual(["on", "on"]);
  });
  it("measures nothing without active rules, or without operations", async () => {
    expect(await measureBuckets(storage)).toEqual([]);
    await put("VALUES (2,'a',1,'PUT','page','x')");
    expect(await measureBuckets(storage, [])).toEqual([]);
    await db.pool.query("DELETE FROM powersync.sync_rules WHERE state = 'ACTIVE'");
    expect(await measureBuckets(storage)).toEqual([]);
  });
  it("gives up a connection that broke, and measures on a new one", async () => {
    await put("VALUES (2,'a',1,'PUT','page','x')");
    await db.pool.query("ALTER TABLE powersync.bucket_data RENAME TO kept");
    await db.pool.query("CREATE VIEW powersync.bucket_data AS SELECT k.* FROM powersync.kept k, (SELECT pg_terminate_backend(pg_backend_pid())) gone");
    try {
      await expect(measureBuckets(storage)).rejects.toThrow();
    } finally {
      await db.pool.query("DROP VIEW powersync.bucket_data");
      await db.pool.query("ALTER TABLE powersync.kept RENAME TO bucket_data");
    }
    expect(await measureBuckets(storage)).toHaveLength(1);
  });
});
