import { randomBytes } from "node:crypto";
import pg from "pg";
import { databaseUrl, migrate, newPool } from "./index.ts";

/**
 * A fresh database for one test file: created with a unique name next to the development database, migrated, and
 * dropped by `drop()`. Tests then never depend on what an earlier run or another package left behind.
 */
export type TestDatabase = { pool: pg.Pool; url: string; name: string; drop: (options?: { waitMs?: number }) => Promise<void> };

/** How long `drop()` waits for the database's connections to close before forcing them. */
export const DROP_WAIT_MS = 5_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function testDatabase(base = databaseUrl(), { migrated = true, max = 8 } = {}): Promise<TestDatabase> {
  const name = `test_${randomBytes(6).toString("hex")}`;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${name}`);
  } finally {
    await admin.end();
  }
  const url = new URL(base);
  url.pathname = `/${name}`;
  const pool = newPool(url.toString(), max);
  if (migrated) await migrate(pool);
  return {
    pool,
    url: url.toString(),
    name,
    drop: async ({ waitMs = DROP_WAIT_MS } = {}) => {
      await pool.end();
      const client = new pg.Client({ connectionString: base });
      await client.connect();
      try {
        // pool.end() resolves once it has asked its connections to close, not once they have. Forcing the drop while
        // one is still closing kills it with an error nobody listens for, which fails the test run. So wait for them
        // to go, and force only what is still open after waitMs.
        const deadline = Date.now() + waitMs;
        const open = async () => (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1", [name])).rows[0]!.n;
        while ((await open()) > 0 && Date.now() < deadline) await sleep(20);
        await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await client.end();
      }
    },
  };
}
