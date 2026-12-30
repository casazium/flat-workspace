import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureRuntimeRole, grantRuntime, MIN_RUNTIME_PASSWORD_LENGTH, RUNTIME_ROLE, RUNTIME_SCHEMAS, runtimePasswordFromEnv, setUpRuntime } from "./runtime.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * The services' role (decision 0109) reads and writes the product's tables, and can do nothing past them. Roles belong
 * to the cluster, so the test uses a role of its own, never the real app_runtime.
 */

let db: TestDatabase;
const role = `rt_${randomBytes(4).toString("hex")}`;
const password = "p".repeat(32);
/** The role's password now: a test below changes it. */
let current = password;
let as: pg.Client;

async function connectAs(user: string, secret: string): Promise<pg.Client> {
  const url = new URL(db.url);
  url.username = user;
  url.password = secret;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  return client;
}

beforeAll(async () => {
  db = await testDatabase();
  const client = await db.pool.connect();
  try {
    await ensureRuntimeRole(client, role, password);
    await grantRuntime(client, role);
  } finally {
    client.release();
  }
  as = await connectAs(role, password);
});
const madeRoles: string[] = [];
afterAll(async () => {
  await as.end().catch(() => {});
  for (const r of madeRoles) await db.pool.query(`DROP OWNED BY ${r}`);
  await db.pool.query(`DROP OWNED BY ${role}`);
  await db.drop();
  const url = new URL(db.url);
  url.pathname = "/postgres";
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    for (const r of [role, ...madeRoles]) await admin.query(`DROP ROLE IF EXISTS ${r}`);
  } finally {
    await admin.end();
  }
});

describe("positive", () => {
  it("reads and writes the product's tables, in every schema the services use", async () => {
    await as.query("INSERT INTO app.workspace (id, name) VALUES ('w_rt', 'Runtime')");
    await as.query("UPDATE app.workspace SET name = 'Renamed' WHERE id = 'w_rt'");
    expect((await as.query("SELECT name FROM app.workspace WHERE id = 'w_rt'")).rows).toEqual([{ name: "Renamed" }]);
    await as.query("DELETE FROM app.workspace WHERE id = 'w_rt'");
    for (const schema of RUNTIME_SCHEMAS) {
      const usage = await as.query<{ ok: boolean }>("SELECT has_schema_privilege(current_user, $1, 'USAGE') AS ok", [schema]);
      expect(usage.rows[0]!.ok, schema).toBe(true);
    }
    expect((await as.query("SELECT count(*)::int AS n FROM auth.\"user\"")).rows[0]).toEqual({ n: 0 });
    expect((await as.query("SELECT count(*)::int AS n FROM meta.migration")).rows[0]!.n).toBeGreaterThan(0);
  });

  it("can listen and notify, take advisory locks, and make temporary tables", async () => {
    await as.query("LISTEN rt_channel");
    await as.query("SELECT pg_notify('rt_channel', 'x')");
    await as.query("SELECT pg_advisory_lock(42); SELECT pg_advisory_unlock(42)");
    await as.query("CREATE TEMP TABLE rt_tmp (x int); DROP TABLE rt_tmp");
  });

  it("can write the sync watch's marker to the write-ahead log", async () => {
    const { rows } = await as.query<{ lsn: string }>("SELECT pg_logical_emit_message(false, 'powersync', 'ping')::text AS lsn");
    expect(rows[0]!.lsn).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
  });

  it("covers every schema the migrations make, so a new one can't be left out", async () => {
    const made = await db.pool.query<{ name: string }>(
      "SELECT nspname AS name FROM pg_namespace WHERE nspname NOT LIKE 'pg\\_%' AND nspname NOT IN ('information_schema', 'public') ORDER BY 1",
    );
    expect(made.rows.map((r) => r.name)).toEqual([...RUNTIME_SCHEMAS].sort());
  });

  it("reads the write-ahead log's size, for the backup watch, and writes the backup records", async () => {
    const wal = await as.query<{ bytes: string }>("SELECT coalesce(sum(size), 0)::bigint AS bytes FROM pg_ls_waldir()");
    expect(Number(wal.rows[0]!.bytes)).toBeGreaterThan(0);
    expect((await as.query("SELECT count(*)::int AS n FROM meta.migration")).rows[0]!.n).toBeGreaterThan(0);
    const backup = await db.pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'meta' AND table_name <> 'migration'");
    for (const { table_name } of backup.rows) {
      const ok = await as.query<{ ok: boolean }>("SELECT has_table_privilege(current_user, $1, 'INSERT, UPDATE, DELETE') AS ok", [`meta.${table_name}`]);
      expect(ok.rows[0]!.ok, table_name).toBe(true);
    }
  });

  it("is set up from the environment by one call that migrates, makes the role and gives its rights", async () => {
    const r = `${role}_setup`;
    madeRoles.push(r);
    const done = await setUpRuntime(db.pool, "s".repeat(MIN_RUNTIME_PASSWORD_LENGTH), r);
    expect(done.migrations).toEqual([]);
    const client = await connectAs(r, "s".repeat(MIN_RUNTIME_PASSWORD_LENGTH));
    try {
      expect((await client.query("SELECT count(*)::int AS n FROM app.workspace")).rows[0]).toEqual({ n: 0 });
      await expect(client.query("UPDATE meta.migration SET checksum = checksum")).rejects.toThrow(/permission denied/);
    } finally {
      await client.end();
    }
    expect(runtimePasswordFromEnv({ APP_RUNTIME_PASSWORD: "x".repeat(MIN_RUNTIME_PASSWORD_LENGTH) })).toBe("x".repeat(MIN_RUNTIME_PASSWORD_LENGTH));
  });

  it("migrates a database that hasn't been yet before it gives the rights, so the new tables are covered", async () => {
    const fresh = await testDatabase(undefined, { migrated: false });
    const r = `${role}_fresh`;
    madeRoles.push(r);
    try {
      const done = await setUpRuntime(fresh.pool, "f".repeat(MIN_RUNTIME_PASSWORD_LENGTH), r);
      expect(done.migrations.length).toBeGreaterThan(0);
      const url = new URL(fresh.url);
      url.username = r;
      url.password = "f".repeat(MIN_RUNTIME_PASSWORD_LENGTH);
      const client = new pg.Client({ connectionString: url.toString() });
      await client.connect();
      try {
        expect((await client.query("SELECT count(*)::int AS n FROM app.workspace")).rows[0]).toEqual({ n: 0 });
      } finally {
        await client.end();
      }
      await fresh.pool.query(`DROP OWNED BY ${r}`);
    } finally {
      await fresh.drop();
    }
  });

  it("is named app_runtime by default", () => {
    expect(RUNTIME_ROLE).toBe("app_runtime");
  });
});

describe("negative", () => {
  it("is no superuser and can make no roles or databases", async () => {
    const r = (await db.pool.query("SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = $1", [role])).rows[0];
    expect(r).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolbypassrls: false });
    await expect(as.query(`CREATE ROLE ${role}_x`)).rejects.toThrow(/permission denied/);
    await expect(as.query(`CREATE DATABASE ${role}_x`)).rejects.toThrow(/permission denied/);
  });

  it("can't run programs or read files on the database server", async () => {
    await expect(as.query("COPY (SELECT 1) TO PROGRAM 'true'")).rejects.toThrow(/permission denied|must be superuser|pg_execute_server_program/);
    await expect(as.query("CREATE TEMP TABLE rt_env (line text); COPY rt_env FROM PROGRAM 'env'")).rejects.toThrow(/permission denied|must be superuser|pg_execute_server_program/);
    await expect(as.query("SELECT pg_read_file('postgresql.conf')")).rejects.toThrow(/permission denied/);
  });

  it("can't change the migration ledger, which only migrations write", async () => {
    await expect(as.query("UPDATE meta.migration SET checksum = 'x'")).rejects.toThrow(/permission denied/);
    await expect(as.query("DELETE FROM meta.migration")).rejects.toThrow(/permission denied/);
    await expect(as.query("INSERT INTO meta.migration (id, checksum) VALUES ('9999_x', 'x')")).rejects.toThrow(/permission denied/);
  });

  it("refuses a setup without a usable password or with an odd role name, and changes nothing", async () => {
    expect(() => runtimePasswordFromEnv({})).toThrow("APP_RUNTIME_PASSWORD is required");
    expect(() => runtimePasswordFromEnv({ APP_RUNTIME_PASSWORD: "" })).toThrow("APP_RUNTIME_PASSWORD is required");
    expect(() => runtimePasswordFromEnv({ APP_RUNTIME_PASSWORD: "x".repeat(MIN_RUNTIME_PASSWORD_LENGTH - 1) })).toThrow("at least");
    await expect(setUpRuntime(db.pool, "short", `${role}_short`)).rejects.toThrow("at least");
    await expect(setUpRuntime(db.pool, "s".repeat(MIN_RUNTIME_PASSWORD_LENGTH), "Bad-Name")).rejects.toThrow("plain lower-case identifier");
    expect((await db.pool.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [`${role}_short`])).rowCount).toBe(0);
  });

  it("can't change the schema: no tables made, altered or dropped", async () => {
    await expect(as.query("CREATE TABLE app.rt_nope (x int)")).rejects.toThrow(/permission denied/);
    await expect(as.query("ALTER TABLE app.workspace ADD COLUMN rt int")).rejects.toThrow(/must be owner/);
    await expect(as.query("DROP TABLE app.workspace")).rejects.toThrow(/must be owner/);
    await expect(as.query("TRUNCATE app.workspace")).rejects.toThrow(/permission denied/);
  });
});

describe("edge cases", () => {
  it("covers a table a later migration makes, as the owner makes it, with its sequence", async () => {
    await db.pool.query("CREATE TABLE app.rt_later (id bigserial PRIMARY KEY, x int)");
    await as.query("INSERT INTO app.rt_later (x) VALUES (1)");
    expect((await as.query("SELECT id, x FROM app.rt_later")).rows).toEqual([{ id: "1", x: 1 }]);
    await db.pool.query("DROP TABLE app.rt_later");
  });

  it("can run again: the rights hold, and the new password replaces the old", async () => {
    const client = await db.pool.connect();
    const next = "q".repeat(32);
    try {
      await ensureRuntimeRole(client, role, next);
      await grantRuntime(client, role);
      current = next;
    } finally {
      client.release();
    }
    await expect(connectAs(role, password)).rejects.toThrow(/password authentication failed/);
    const again = await connectAs(role, next);
    try {
      expect((await again.query("SELECT count(*)::int AS n FROM app.workspace")).rows[0]).toEqual({ n: 0 });
    } finally {
      await again.end();
    }
  });

  it("connects and makes temporary tables where the database has taken those rights from everyone", async () => {
    await db.pool.query(`REVOKE CONNECT, TEMPORARY ON DATABASE ${db.name} FROM PUBLIC`);
    try {
      const fresh = await connectAs(role, current);
      try {
        await fresh.query("CREATE TEMP TABLE rt_revoked (x int)");
      } finally {
        await fresh.end();
      }
    } finally {
      await db.pool.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${db.name} TO PUBLIC`);
    }
  });

  it("runs again, and two runs at once both finish", async () => {
    const r = `${role}_twice`;
    madeRoles.push(r);
    const pw = "t".repeat(MIN_RUNTIME_PASSWORD_LENGTH);
    await Promise.all([setUpRuntime(db.pool, pw, r), setUpRuntime(db.pool, pw, r)]);
    await setUpRuntime(db.pool, pw, r);
    const client = await connectAs(r, pw);
    await client.end();
  });

  it("takes the powers away from a role of that name that already had them", async () => {
    const strong = `${role}_strong`;
    await db.pool.query(`CREATE ROLE ${strong} WITH LOGIN SUPERUSER CREATEDB CREATEROLE REPLICATION BYPASSRLS`);
    try {
      const client = await db.pool.connect();
      try {
        await ensureRuntimeRole(client, strong, password);
      } finally {
        client.release();
      }
      const r = (await db.pool.query("SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolinherit FROM pg_roles WHERE rolname = $1", [strong])).rows[0];
      expect(r).toEqual({ rolsuper: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolbypassrls: false, rolinherit: false });
    } finally {
      await db.pool.query(`DROP ROLE ${strong}`);
    }
  });

  it("quotes an unusual role name rather than running it", async () => {
    const odd = `${role}"; DROP TABLE app.workspace; --`;
    const client = await db.pool.connect();
    try {
      await ensureRuntimeRole(client, odd, password);
      await grantRuntime(client, odd);
    } finally {
      client.release();
    }
    expect((await db.pool.query("SELECT to_regclass('app.workspace') IS NOT NULL AS there")).rows[0]).toEqual({ there: true });
    await db.pool.query(`DROP OWNED BY "${odd.replaceAll('"', '""')}"`);
    await db.pool.query(`DROP ROLE "${odd.replaceAll('"', '""')}"`);
  });
});
