import type pg from "pg";
import { migrate } from "./index.ts";

/**
 * The role apps/server and apps/sync connect as (decision 0109): it reads and writes the product's tables and nothing
 * more. It isn't a superuser and can't make roles, databases or tables, so a flaw in either service can't reach past
 * the data: no server-side programs (COPY ... PROGRAM), no files, no other database. Migrations, PowerSync's setup and
 * the backups keep the owner's role. Roles belong to the cluster and their passwords to the deployment, so the role is
 * made by a one-shot step before the services start (`node packages/db/src/bin.ts runtime`, as the owner), which
 * migrates first and then gives the role its rights again, so a table a migration adds is covered.
 */

export const RUNTIME_ROLE = "app_runtime";
/** The schemas the services use: the product's tables, sign-in, the migration and backup records, page bodies. */
export const RUNTIME_SCHEMAS = ["app", "auth", "meta", "page_bodies"] as const;
/** Deployments generate it (openssl rand -hex 32, or Coolify's SERVICE_PASSWORD_*): a short one is a mistake. */
export const MIN_RUNTIME_PASSWORD_LENGTH = 24;
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** The role's password from APP_RUNTIME_PASSWORD, refused when missing or short: the services can't log in without it. */
export function runtimePasswordFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const value = env["APP_RUNTIME_PASSWORD"];
  if (value === undefined || value === "") throw new RangeError("APP_RUNTIME_PASSWORD is required");
  if (value.length < MIN_RUNTIME_PASSWORD_LENGTH) throw new RangeError(`APP_RUNTIME_PASSWORD must be at least ${MIN_RUNTIME_PASSWORD_LENGTH} characters`);
  return value;
}

/**
 * Migrates, then makes `role` (or sets its password) and gives it its rights, in one transaction that keeps the password
 * out of the server's statement log. Two runs at once wait for each other. Every step can run again.
 */
export async function setUpRuntime(pool: pg.Pool, password: string, role: string = RUNTIME_ROLE): Promise<{ migrations: string[] }> {
  if (!IDENTIFIER.test(role)) throw new RangeError("the role must be a plain lower-case identifier");
  if (password.length < MIN_RUNTIME_PASSWORD_LENGTH) throw new RangeError(`the password must be at least ${MIN_RUNTIME_PASSWORD_LENGTH} characters`);
  const migrations = await migrate(pool);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    try {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('flat-workspace.runtime-setup'))");
      await client.query("SET LOCAL log_statement = 'none'");
      await client.query("SET LOCAL log_min_duration_statement = -1");
      await ensureRuntimeRole(client, role, password);
      await grantRuntime(client, role);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  } finally {
    client.release();
  }
  return { migrations };
}

type Client = Pick<pg.ClientBase, "query">;
const quoted = (client: Client, name: string) => client.query<{ q: string }>("SELECT quote_ident($1) AS q", [name]).then((r) => r.rows[0]!.q);

/**
 * Makes `role` able to log in with `password`, without any of the cluster-wide powers, or changes its password if it
 * exists. Run in a transaction that doesn't log statements: the password is in one.
 */
export async function ensureRuntimeRole(client: Client, role: string, password: string): Promise<void> {
  const exists = (await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role])).rowCount !== 0;
  const verb = exists ? "ALTER" : "CREATE";
  const sql = await client.query<{ sql: string }>(
    `SELECT format('${verb} ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD %L', $1::text, $2::text) AS sql`,
    [role, password],
  );
  await client.query(sql.rows[0]!.sql);
}

/**
 * Gives `role` what the services need in the current database, and no more: to connect and make temporary tables (granted
 * outright, so it holds where PUBLIC's defaults are revoked), and
 * to read and write every table, sequence and function in RUNTIME_SCHEMAS. Tables made later by whoever runs this get
 * the same rights by default. Every statement can run again.
 */
export async function grantRuntime(client: Client, role: string): Promise<void> {
  const who = await quoted(client, role);
  const database = await quoted(client, (await client.query<{ d: string }>("SELECT current_database() AS d")).rows[0]!.d);
  await client.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${database} TO ${who}`);
  for (const schema of RUNTIME_SCHEMAS) {
    await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${who}`);
    await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${who}`);
    await client.query(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA ${schema} TO ${who}`);
    await client.query(`GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${schema} TO ${who}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${who}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO ${who}`);
    await client.query(`ALTER DEFAULT PRIVILEGES IN SCHEMA ${schema} GRANT EXECUTE ON FUNCTIONS TO ${who}`);
  }
  // The migration ledger is the owner's: only migrate() writes it. A service able to change it could make the next
  // deployment refuse to start, or run an old migration again.
  await client.query(`REVOKE INSERT, UPDATE, DELETE ON meta.migration FROM ${who}`);
  // The backup watch reads the write-ahead log's size (apps/server/src/backups/watch.ts): this one function, rather
  // than the whole of pg_monitor.
  await client.query(`GRANT EXECUTE ON FUNCTION pg_catalog.pg_ls_waldir() TO ${who}`);
}
