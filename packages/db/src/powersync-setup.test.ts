import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIN_PASSWORD_LENGTH, setupFromEnv, setUpPowerSync, STORAGE_SETTINGS, type PowerSyncSetup } from "./powersync.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Readying a deployment's database for PowerSync (M2 PR 9b). Roles belong to the cluster, so every test uses role and
 * database names of its own: the real powersync_role is logged in to by the development and CI PowerSync services,
 * and changing its password here would cut them off.
 */

let db: TestDatabase;
const tag = randomBytes(4).toString("hex");
const made: { roles: string[]; databases: string[] } = { roles: [], databases: [] };
const pw = (c: string) => c.repeat(MIN_PASSWORD_LENGTH);

/** A stand-in for migration 0007's role, and names for the storage role and database. */
async function names(): Promise<Required<Pick<PowerSyncSetup, "role" | "storageRole" | "storageDatabase">>> {
  const n = made.roles.length;
  const role = `ps_role_${tag}_${n}`;
  await db.pool.query(`CREATE ROLE ${role} WITH REPLICATION NOLOGIN`);
  made.roles.push(role, `ps_storage_${tag}_${n}`);
  made.databases.push(`ps_storage_${tag}_${n}`);
  return { role, storageRole: `ps_storage_${tag}_${n}`, storageDatabase: `ps_storage_${tag}_${n}` };
}

/** The storage role's own connection, as PowerSync has it. */
async function asStorage<T>(n: { storageRole: string; storageDatabase: string }, password: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const url = new URL(db.url);
  url.username = n.storageRole;
  url.password = password;
  url.pathname = `/${n.storageDatabase}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
async function settingsOf(client: pg.Client): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const name of Object.keys(STORAGE_SETTINGS)) found[name] = (await client.query<{ value: string }>("SELECT current_setting($1) AS value", [name])).rows[0]!.value;
  return found;
}

/** A history of our own, shaped as sync keeps one: what changed, by bucket, in order. `bucket` says which bucket an entry is in. */
async function history(client: pg.Client, entries: number, bucket: string): Promise<void> {
  await client.query("DROP TABLE IF EXISTS history");
  await client.query("CREATE TABLE history (part int NOT NULL, bucket text NOT NULL, entry bigint NOT NULL, sum bigint NOT NULL, body text, PRIMARY KEY (part, bucket, entry))");
  await client.query(`INSERT INTO history SELECT 1, 'bucket ' || ${bucket}, n, n, repeat('x', 200) FROM generate_series(1, $1::int) n`, [entries]);
  await client.query("ANALYZE history");
}
type Plan = { "Node Type": string; "Actual Rows": number; "Actual Loops": number; "Rows Removed by Filter"?: number; "Rows Removed by Join Filter"?: number; Plans?: Plan[] };
/** Asks for the newest entries of the buckets in a JSON list, and says how many it read for it, and which joins it used. */
async function newest(client: pg.Client, after: number): Promise<{ rows: number; read: number; joins: string[] }> {
  const buckets = (await client.query<{ bucket: string }>("SELECT DISTINCT bucket FROM history ORDER BY bucket LIMIT 4")).rows;
  const asked = JSON.stringify(buckets.map((b) => ({ ...b, after })));
  const sql = "SELECT h.bucket, sum(h.sum), count(*) FROM history h JOIN (SELECT a ->> 'bucket' AS bucket, (a ->> 'after')::bigint AS after FROM jsonb_array_elements($1::jsonb) a) a ON h.bucket = a.bucket AND h.entry > a.after WHERE h.part = 1 GROUP BY h.bucket";
  const { rows } = await client.query(sql, [asked]);
  const plan = (await client.query<{ "QUERY PLAN": Array<{ Plan: Plan }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, [asked])).rows[0]!["QUERY PLAN"][0]!.Plan;
  let read = 0;
  const joins: string[] = [];
  const walk = (node: Plan) => {
    if (/Scan$/.test(node["Node Type"]) && node["Node Type"] !== "Function Scan") read += (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"];
    if (/Join$|^Nested Loop$/.test(node["Node Type"])) joins.push(node["Node Type"]);
    node.Plans?.forEach(walk);
  };
  walk(plan);
  return { rows: rows.length, read, joins };
}

/** Whether `user` can log in to `database` with `password`. */
async function logsIn(user: string, password: string, database = db.name): Promise<boolean> {
  const url = new URL(db.url);
  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: url.toString() });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {});
  }
}

beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
});
afterAll(async () => {
  for (const database of made.databases) await db.pool.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
  for (const role of made.roles) await db.pool.query(`DROP ROLE IF EXISTS ${role}`);
  await db.drop();
});

describe("positive", () => {
  it("migrates, gives PowerSync's role its login, and makes the storage role and its database", async () => {
    const n = await names();
    const done = await setUpPowerSync(db.pool, { rolePassword: pw("r"), storagePassword: pw("s"), ...n });
    expect(done.migrations).toContain("0007_powersync");
    expect(done.createdDatabase).toBe(true);
    expect(await logsIn(n.role, pw("r"))).toBe(true);
    expect(await logsIn(n.storageRole, pw("s"), n.storageDatabase)).toBe(true);
    const owner = await db.pool.query<{ owner: string }>("SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1", [n.storageDatabase]);
    expect(owner.rows[0]!.owner).toBe(n.storageRole);
    expect((await db.pool.query<{ rolreplication: boolean }>("SELECT rolreplication FROM pg_roles WHERE rolname = $1", [n.role])).rows[0]!.rolreplication).toBe(true);
  });

  it("has the storage role read only the newest entries of its buckets, not the whole history", async () => {
    const n = await names();
    await setUpPowerSync(db.pool, { rolePassword: pw("r"), storagePassword: pw("s"), ...n });
    await asStorage(n, pw("s"), async (client) => {
      expect(await settingsOf(client)).toEqual(STORAGE_SETTINGS);
      await history(client, 40_000, "n % 200");
      expect(await newest(client, 39_600)).toEqual({ rows: 4, read: 8, joins: ["Nested Loop"] });
      // As Postgres comes, it reads all of it: without this, the test would pass whatever the settings did.
      for (const name of Object.keys(STORAGE_SETTINGS)) await client.query(`SET ${name} = on`);
      expect((await newest(client, 39_600)).read).toBeGreaterThan(30_000);
    });
  });

  it("reads both passwords from the environment", () => {
    expect(setupFromEnv({ POWERSYNC_ROLE_PASSWORD: pw("a"), POWERSYNC_STORAGE_PASSWORD: pw("b") })).toEqual({ rolePassword: pw("a"), storagePassword: pw("b") });
  });
});

describe("negative", () => {
  it("refuses missing, short or equal passwords, and names that aren't plain identifiers, before changing anything", async () => {
    expect(() => setupFromEnv({})).toThrow("POWERSYNC_ROLE_PASSWORD is required");
    expect(() => setupFromEnv({ POWERSYNC_ROLE_PASSWORD: pw("a"), POWERSYNC_STORAGE_PASSWORD: "" })).toThrow("POWERSYNC_STORAGE_PASSWORD is required");
    expect(() => setupFromEnv({ POWERSYNC_ROLE_PASSWORD: "short", POWERSYNC_STORAGE_PASSWORD: pw("b") })).toThrow(`at least ${MIN_PASSWORD_LENGTH}`);
    const n = await names();
    await expect(setUpPowerSync(db.pool, { rolePassword: "x".repeat(MIN_PASSWORD_LENGTH - 1), storagePassword: pw("s"), ...n })).rejects.toThrow(`at least ${MIN_PASSWORD_LENGTH}`);
    await expect(setUpPowerSync(db.pool, { rolePassword: pw("r"), storagePassword: pw("r"), ...n })).rejects.toThrow("must differ");
    for (const bad of [{ role: "Robert" }, { storageRole: "a;DROP ROLE x" }, { storageDatabase: "" }, { storageDatabase: "x".repeat(64) }]) {
      await expect(setUpPowerSync(db.pool, { rolePassword: pw("r"), storagePassword: pw("s"), ...n, ...bad })).rejects.toThrow("plain lower-case identifier");
    }
    expect(await logsIn(n.role, pw("r"))).toBe(false);
    expect((await db.pool.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [n.storageRole])).rowCount).toBe(0);
  });

  it("has the storage role compile nothing, however dear a query looks", async () => {
    const n = await names();
    await setUpPowerSync(db.pool, { rolePassword: pw("r"), storagePassword: pw("s"), ...n });
    await asStorage(n, pw("s"), async (client) => {
      const compiles = async () => "JIT" in (await client.query<{ "QUERY PLAN": object[] }>("EXPLAIN (ANALYZE, FORMAT JSON) SELECT sum(n) FROM generate_series(1, 10) n")).rows[0]!["QUERY PLAN"][0]!;
      await client.query("SET jit_above_cost = 0");
      expect(await compiles()).toBe(false);
      await client.query("SET jit = on");
      expect(await compiles()).toBe((await client.query<{ available: boolean }>("SELECT pg_jit_available() AS available")).rows[0]!.available);
    });
  });

  it("leaves every other role's plans alone", async () => {
    const n = await names();
    const before = await db.pool.query("SELECT setrole::regrole::text AS role, setconfig FROM pg_db_role_setting WHERE setrole::regrole::text NOT LIKE 'ps\\_storage\\_%' ORDER BY 1");
    await setUpPowerSync(db.pool, { rolePassword: pw("r"), storagePassword: pw("s"), ...n });
    expect((await db.pool.query("SELECT setrole::regrole::text AS role, setconfig FROM pg_db_role_setting WHERE setrole::regrole::text NOT LIKE 'ps\\_storage\\_%' ORDER BY 1")).rows).toEqual(before.rows);
    expect((await db.pool.query<{ rolconfig: string[] | null }>("SELECT rolconfig FROM pg_roles WHERE rolname = $1", [n.role])).rows[0]!.rolconfig).toBeNull();
  });

  it("refuses when migration 0007's role is missing, and creates no storage role then", async () => {
    const storageRole = `ps_storage_${tag}_missing`;
    made.roles.push(storageRole);
    await expect(setUpPowerSync(db.pool, { rolePassword: pw("r"), storagePassword: pw("s"), role: `ps_nobody_${tag}`, storageRole, storageDatabase: `ps_db_${tag}_missing` })).rejects.toThrow(
      "doesn't exist",
    );
    expect((await db.pool.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [storageRole])).rowCount).toBe(0);
  });
});

describe("edge cases", () => {
  it("runs again to change both passwords, keeping the storage database", async () => {
    const n = await names();
    await setUpPowerSync(db.pool, { rolePassword: pw("r"), storagePassword: pw("s"), ...n });
    await db.pool.query(`CREATE TABLE IF NOT EXISTS marker (x int)`);
    const again = await setUpPowerSync(db.pool, { rolePassword: pw("R"), storagePassword: pw("S"), ...n });
    expect(again).toEqual({ migrations: [], createdDatabase: false });
    expect(await logsIn(n.role, pw("r"))).toBe(false);
    expect(await logsIn(n.role, pw("R"))).toBe(true);
    expect(await logsIn(n.storageRole, pw("S"), n.storageDatabase)).toBe(true);
  });

  it("gives a storage role from before its settings, and keeps what an operator set besides", async () => {
    const n = await names();
    await db.pool.query(`CREATE ROLE ${n.storageRole} WITH LOGIN PASSWORD '${pw("o")}'`);
    await db.pool.query(`ALTER ROLE ${n.storageRole} SET work_mem = '7MB'`);
    await db.pool.query(`ALTER ROLE ${n.storageRole} SET jit = on`);
    for (const password of [pw("s"), pw("S")]) await setUpPowerSync(db.pool, { rolePassword: pw("r"), storagePassword: password, ...n });
    await asStorage(n, pw("S"), async (client) => {
      expect(await settingsOf(client)).toEqual(STORAGE_SETTINGS);
      expect((await client.query("SHOW work_mem")).rows[0]).toEqual({ work_mem: "7MB" });
    });
  });

  it("goes by the index too when one bucket holds nearly everything, for a device that has nothing yet, and with no history", async () => {
    const n = await names();
    await setUpPowerSync(db.pool, { rolePassword: pw("r"), storagePassword: pw("s"), ...n });
    await asStorage(n, pw("s"), async (client) => {
      await history(client, 40_000, "CASE WHEN n % 200 < 195 THEN 0 ELSE n % 200 END");
      const { rows, read, joins } = await newest(client, 39_600);
      expect({ rows, joins }).toEqual({ rows: 4, joins: ["Nested Loop"] });
      expect(read).toBeLessThanOrEqual(400);
      // Everything is asked for: every entry of the four is read, once.
      expect((await newest(client, 0)).read).toBe(39_000 + 3 * 200);
      await history(client, 0, "n");
      expect(await newest(client, 0)).toMatchObject({ rows: 0, read: 0 });
    });
  });

  it("lets two setups race: both succeed, and one storage database is made", async () => {
    const n = await names();
    const results = await Promise.all([
      setUpPowerSync(db.pool, { rolePassword: pw("r"), storagePassword: pw("s"), ...n }),
      setUpPowerSync(db.pool, { rolePassword: pw("r"), storagePassword: pw("s"), ...n }),
    ]);
    expect(results.filter((r) => r.createdDatabase)).toHaveLength(1);
    expect(await logsIn(n.storageRole, pw("s"), n.storageDatabase)).toBe(true);
  });

  it("accepts passwords of exactly the minimum length, and quotes in them", async () => {
    const n = await names();
    const quoted = `it's "quoted"; \\ ${"q".repeat(MIN_PASSWORD_LENGTH)}`;
    await setUpPowerSync(db.pool, { rolePassword: "m".repeat(MIN_PASSWORD_LENGTH), storagePassword: quoted, ...n });
    expect(await logsIn(n.role, "m".repeat(MIN_PASSWORD_LENGTH))).toBe(true);
    expect(await logsIn(n.storageRole, quoted, n.storageDatabase)).toBe(true);
  });
});
