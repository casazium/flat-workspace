import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MIN_PASSWORD_LENGTH, setupFromEnv, setUpPowerSync, type PowerSyncSetup } from "./powersync.ts";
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
