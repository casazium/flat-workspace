import type pg from "pg";
import { migrate } from "./index.ts";

/**
 * What a deployment needs before PowerSync can start (M2 PR 9b; decision 0023). Migration 0007 makes
 * `powersync_role` without a login, because roles belong to the cluster and its password belongs to the deployment.
 * This gives it one, and makes the role and database PowerSync keeps its bucket storage in. Run once per deployment
 * start, before PowerSync, as `node packages/db/src/bin.ts powersync` (deploy/staging, deploy/coolify).
 *
 * It migrates first, so the publication lists every synced table before PowerSync's first start: PowerSync copies
 * tables only then, or when its streams change. Every step can run again; a second run changes only the passwords,
 * and gives a storage role made earlier its settings.
 */

export const POWERSYNC_ROLE = "powersync_role";
export const STORAGE_ROLE = "powersync_storage";
export const STORAGE_DATABASE = "powersync_storage";
/**
 * How Postgres plans the storage role's queries (decision 0209). For every change, for everyone who has the app open,
 * PowerSync reads the newest entries of their few buckets, which an index finds at once. It names the buckets in a JSON
 * list, which Postgres takes for 100 long ones, so it read the whole history of every workspace and joined that instead.
 * Without these two joins it goes by the index. JIT, which compiles what looks expensive, would take longer than the query.
 */
export const STORAGE_SETTINGS = { enable_hashjoin: "off", enable_mergejoin: "off", jit: "off" } as const;
/** Deployments generate these (openssl rand -hex 32, or Coolify's SERVICE_PASSWORD_*): short ones are a mistake. */
export const MIN_PASSWORD_LENGTH = 24;

export type PowerSyncSetup = {
  rolePassword: string;
  storagePassword: string;
  /** For tests, which mustn't change the real roles' passwords while a PowerSync service is logged in with them. */
  role?: string;
  storageRole?: string;
  storageDatabase?: string;
};

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** Reads the setup from the environment, refusing what is missing or too short. */
export function setupFromEnv(env: NodeJS.ProcessEnv = process.env): PowerSyncSetup {
  const read = (name: string): string => {
    const value = env[name];
    if (value === undefined || value === "") throw new RangeError(`${name} is required`);
    if (value.length < MIN_PASSWORD_LENGTH) throw new RangeError(`${name} must be at least ${MIN_PASSWORD_LENGTH} characters`);
    return value;
  };
  return { rolePassword: read("POWERSYNC_ROLE_PASSWORD"), storagePassword: read("POWERSYNC_STORAGE_PASSWORD") };
}

export async function setUpPowerSync(pool: pg.Pool, setup: PowerSyncSetup): Promise<{ migrations: string[]; createdDatabase: boolean }> {
  const { rolePassword, storagePassword, role = POWERSYNC_ROLE, storageRole = STORAGE_ROLE, storageDatabase = STORAGE_DATABASE } = setup;
  for (const [what, name] of [
    ["role", role],
    ["storageRole", storageRole],
    ["storageDatabase", storageDatabase],
  ] as const) {
    if (!IDENTIFIER.test(name)) throw new RangeError(`${what} must be a plain lower-case identifier`);
  }
  for (const password of [rolePassword, storagePassword]) {
    if (password.length < MIN_PASSWORD_LENGTH) throw new RangeError(`passwords must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (rolePassword === storagePassword) throw new RangeError("the two passwords must differ");

  const migrations = await migrate(pool);
  const client = await pool.connect();
  let createdDatabase = false;
  try {
    // Two setups at once (two deployments starting together) would collide on the same role rows and database name,
    // so the whole setup holds a session lock. CREATE DATABASE can't run in a transaction, so a transaction lock won't do.
    await client.query("SELECT pg_advisory_lock(hashtext('flat-workspace.powersync-setup'))");
    try {
      await client.query("BEGIN");
      // A password must never reach the server's statement log.
      await client.query("SET LOCAL log_statement = 'none'");
      await client.query("SET LOCAL log_min_duration_statement = -1");
      try {
        const exists = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [role]);
        if (exists.rowCount === 0) throw new RangeError(`the role ${role} doesn't exist; migration 0007 makes it`);
        await client.query((await client.query<{ sql: string }>("SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', $1::text, $2::text) AS sql", [role, rolePassword])).rows[0]!.sql);
        const storage = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [storageRole]);
        const verb = storage.rowCount === 0 ? "CREATE" : "ALTER";
        await client.query((await client.query<{ sql: string }>(`SELECT format('${verb} ROLE %I WITH LOGIN PASSWORD %L', $1::text, $2::text) AS sql`, [storageRole, storagePassword])).rows[0]!.sql);
        // They hold from the role's next login: PowerSync starts after this.
        for (const [name, value] of Object.entries(STORAGE_SETTINGS)) await client.query(`ALTER ROLE ${storageRole} SET ${name} = ${value}`);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
      if ((await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [storageDatabase])).rowCount === 0) {
        await client.query(`CREATE DATABASE ${storageDatabase} OWNER ${storageRole}`);
        createdDatabase = true;
      }
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtext('flat-workspace.powersync-setup'))");
    }
  } finally {
    client.release();
  }
  return { migrations, createdDatabase };
}
