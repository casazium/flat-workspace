import { randomBytes } from "node:crypto";
import pg from "pg";
import { databaseUrl, migrate, newPool } from "./index.ts";

/**
 * A fresh database for one test file: created with a unique name next to the development database, migrated, and
 * dropped by `drop()`. Tests then never depend on what an earlier run or another package left behind.
 */
export type TestDatabase = { pool: pg.Pool; url: string; name: string; drop: () => Promise<void> };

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
    drop: async () => {
      await pool.end();
      const client = new pg.Client({ connectionString: base });
      await client.connect();
      try {
        await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await client.end();
      }
    },
  };
}
