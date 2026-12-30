import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";

/**
 * The application database: connection settings and migrations shared by `apps/sync` and `apps/server`.
 * Migrations are plain SQL files, `NNNN_name.sql`, applied in order, each in its own transaction. An applied
 * migration is recorded with a checksum, so editing one after it has run is refused rather than silently skipped.
 */

/** The local development database (the Postgres container in spikes/row-sync/docker-compose.yml). */
export const DEFAULT_DATABASE_URL = "postgres://spike:spike-local-only@127.0.0.1:54329/app";
export const databaseUrl = (env: NodeJS.ProcessEnv = process.env): string => env["DATABASE_URL"] ?? DEFAULT_DATABASE_URL;
/**
 * Connections to Postgres. One that is lost while nothing is asked of it, idle in the pool or held for a lock, only
 * emits an error, and Node ends the process for an error nobody listens to: a restart of Postgres would take the whole
 * service with it. The pool replaces such a connection, and a query on one still fails as any other does.
 */
export function newPool(url = databaseUrl(), max = 8, connectWithinMs = 0): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max, connectionTimeoutMillis: connectWithinMs });
  const lost = (error: Error) => console.error(`database: a connection was lost: ${error.message}`);
  // The pool listens to its idle connections and passes on what they emit; one in use has only this.
  pool.on("error", lost);
  pool.on("connect", (client) => void client.on("error", () => {}));
  return pool;
}

export const MIGRATIONS_DIR = new URL("../migrations/", import.meta.url);
const NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

export type Migration = { id: string; sql: string; checksum: string };

export class MigrationError extends Error {
  override name = "MigrationError";
}

/** The migrations in a folder, in order. Files that don't match `NNNN_name.sql` are refused, not skipped. */
export function readMigrations(dir: URL = MIGRATIONS_DIR): Migration[] {
  const names = readdirSync(dir).sort();
  const seen = new Set<string>();
  return names.map((name) => {
    const match = NAME.exec(name);
    if (match === null) throw new MigrationError(`unexpected file in migrations: ${name}`);
    if (seen.has(match[1]!)) throw new MigrationError(`two migrations numbered ${match[1]}`);
    seen.add(match[1]!);
    const sql = readFileSync(new URL(name, dir), "utf8");
    if (sql.trim() === "") throw new MigrationError(`empty migration: ${name}`);
    return { id: name.slice(0, -4), sql, checksum: createHash("sha256").update(sql).digest("hex") };
  });
}

const LOCK = "hashtext('flat-workspace.migrate')";

/**
 * Applies every migration not yet recorded, in order, and returns the ids it applied. Safe to run concurrently and
 * repeatedly: callers serialize on an advisory lock. A failing migration rolls back and nothing after it runs.
 */
export async function migrate(pool: pg.Pool, migrations: Migration[] = readMigrations()): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query(`SELECT pg_advisory_lock(${LOCK})`);
    try {
      await client.query("CREATE SCHEMA IF NOT EXISTS meta");
      await client.query("CREATE TABLE IF NOT EXISTS meta.migration (id text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
      const applied = new Map((await client.query<{ id: string; checksum: string }>("SELECT id, checksum FROM meta.migration")).rows.map((r) => [r.id, r.checksum]));
      const known = new Set(migrations.map((m) => m.id));
      for (const id of applied.keys()) if (!known.has(id)) throw new MigrationError(`the database has migration ${id}, which this code doesn't know`);
      const ran: string[] = [];
      for (const migration of migrations) {
        const checksum = applied.get(migration.id);
        if (checksum !== undefined) {
          if (checksum !== migration.checksum) throw new MigrationError(`migration ${migration.id} was changed after it was applied`);
          continue;
        }
        await client.query("BEGIN");
        try {
          await client.query(migration.sql);
          await client.query("INSERT INTO meta.migration (id, checksum) VALUES ($1, $2)", [migration.id, migration.checksum]);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw new MigrationError(`migration ${migration.id} failed: ${(error as Error).message}`);
        }
        ran.push(migration.id);
      }
      return ran;
    } finally {
      await client.query(`SELECT pg_advisory_unlock(${LOCK})`);
    }
  } finally {
    client.release();
  }
}

export { ACCESS_CHANNEL, MAX_NOTICE_BYTES, noticePayloads, notifyAccess, parseNotice, type AccessNotice } from "./notices.ts";
