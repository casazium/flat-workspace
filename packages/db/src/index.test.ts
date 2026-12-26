import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { databaseUrl, DEFAULT_DATABASE_URL, migrate, MigrationError, newPool, readMigrations, type Migration } from "./index.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/** A folder of migration files, for testing the reader. */
function folder(files: Record<string, string>): URL {
  const dir = mkdtempSync(join(tmpdir(), "migrations-"));
  for (const [name, sql] of Object.entries(files)) writeFileSync(join(dir, name), sql);
  return pathToFileURL(`${dir}/`);
}
const m = (id: string, sql: string): Migration => ({ id, sql, checksum: `sum-${sql}` });

let db: TestDatabase;
beforeAll(async () => {
  db = await testDatabase(undefined, { migrated: false });
});
afterAll(async () => {
  await db.drop();
});
const tables = async (schema: string) =>
  (await db.pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name", [schema])).rows.map((r) => r.table_name);

describe("positive", () => {
  it("applies every migration in order to an empty database, and records each", async () => {
    const ran = await migrate(db.pool);
    expect(ran).toEqual(readMigrations().map((x) => x.id));
    expect(ran[0]).toBe("0001_page_bodies");
    expect(await tables("page_bodies")).toEqual(["page_author", "page_body", "page_history", "page_update"]);
    expect(await tables("app")).toEqual([
      "agent_action",
      "ai_billed",
      "ai_month_total",
      "ai_notice",
      "ai_person_setting",
      "ai_setting",
      "ai_usage",
      "api_call_count",
      "api_token",
      "attachment",
      "attachment_shown",
      "attachment_unused",
      "billing_customer",
      "code_request",
      "comment",
      "comment_thread",
      "database_property",
      "database_text_due",
      "database_view",
      "export_job",
      "favorite",
      "file_check",
      "file_look",
      "file_scan",
      "formula_definition",
      "formula_graph_status",
      "guest_comment",
      "guest_comment_thread",
      "guest_page",
      "guest_relation",
      "import_file",
      "import_item",
      "import_job", "import_made",
      "import_row",
      "invite",
      "invite_redemption",
      "legacy_member",
      "link_preview_request",
      "notification",
      "notification_email",
      "notification_setting",
      "notification_slack",
      "oauth_client",
      "oauth_code",
      "oauth_grant_token",
      "page",
      "page_deletion",
      "page_link",
      "page_link_token",
      "page_mention",
      "page_share",
      "page_text",
      "page_text_changed",
      "page_text_due",
      "page_words",
      "plan_notice",
      "profile",
      "property_conflicts",
      "relation_edge",
      "row_values",
      "slack_install",
      "stripe_event",
      "template_request",
      "workspace",
      "workspace_member",
      "workspace_plan",
      "workspace_plan_change",
      "write_ledger",
    ]);
    expect(await tables("auth")).toEqual(["account", "rate_limit", "session", "user", "verification"]);
    expect((await db.pool.query("SELECT id FROM meta.migration ORDER BY id")).rows.map((r) => r.id)).toEqual(ran);
    expect(await tables("meta")).toEqual(["backup_run", "mail_alert", "mail_count", "migration", "restore_notice", "terms_acceptance"]);
  });

  it("then has nothing left to apply", async () => {
    expect(await migrate(db.pool)).toEqual([]);
  });

  it("enforces the schema: a body needs its page, and deleting the page deletes its body", async () => {
    await db.pool.query("INSERT INTO app.workspace (id, name) VALUES ('w1', 'Studio')");
    await db.pool.query("INSERT INTO app.page (id, workspace_id, sort_key) VALUES ('p1', 'w1', 'a')");
    await db.pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ('p1', '\\x00')");
    await expect(db.pool.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ('nope', '\\x00')")).rejects.toThrow(/foreign key/);
    await db.pool.query("DELETE FROM app.page WHERE id = 'p1'");
    expect((await db.pool.query("SELECT 1 FROM page_bodies.page_body WHERE page_id = 'p1'")).rowCount).toBe(0);
  });

  it("reads the migration files in order with a checksum each", () => {
    const read = readMigrations(folder({ "0002_b.sql": "SELECT 2;", "0001_a.sql": "SELECT 1;" }));
    expect(read.map((x) => x.id)).toEqual(["0001_a", "0002_b"]);
    expect(read[0]!.checksum).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("negative", () => {
  it("refuses a migration changed after it was applied", async () => {
    const changed = readMigrations().map((x, i) => (i === 0 ? { ...x, checksum: "edited" } : x));
    await expect(migrate(db.pool, changed)).rejects.toThrow("was changed after it was applied");
  });

  it("refuses to run code that doesn't know a migration the database has", async () => {
    await expect(migrate(db.pool, readMigrations().slice(0, 1))).rejects.toThrow("doesn't know");
  });

  it("rolls back a failing migration, records nothing, and runs nothing after it", async () => {
    const extra = [...readMigrations(), m("9001_half", "CREATE TABLE app.half (x int); SELECT * FROM missing_table;"), m("9002_after", "CREATE TABLE app.after (x int);")];
    await expect(migrate(db.pool, extra)).rejects.toThrow(MigrationError);
    expect(await tables("app")).not.toContain("half");
    expect(await tables("app")).not.toContain("after");
    expect((await db.pool.query("SELECT 1 FROM meta.migration WHERE id LIKE '9%'")).rowCount).toBe(0);
  });

  it("refuses unexpected, duplicate-numbered and empty files", () => {
    expect(() => readMigrations(folder({ "0001_a.sql": "SELECT 1;", "notes.txt": "x" }))).toThrow("unexpected file");
    expect(() => readMigrations(folder({ "0001_a.sql": "SELECT 1;", "0001_b.sql": "SELECT 2;" }))).toThrow("two migrations numbered 0001");
    expect(() => readMigrations(folder({ "0001_a.sql": "  \n" }))).toThrow("empty migration");
    expect(() => readMigrations(folder({ "1_a.sql": "SELECT 1;" }))).toThrow("unexpected file");
  });
});

describe("edge cases", () => {
  it("serializes concurrent runs, so each migration is applied once", async () => {
    const fresh = await testDatabase(undefined, { migrated: false });
    try {
      const runs = await Promise.all([migrate(fresh.pool), migrate(fresh.pool), migrate(fresh.pool)]);
      expect(runs.flat().sort()).toEqual(readMigrations().map((x) => x.id).sort());
    } finally {
      await fresh.drop();
    }
  });

  it("does nothing with no migrations and an empty database", async () => {
    const fresh = await testDatabase(undefined, { migrated: false });
    try {
      expect(await migrate(fresh.pool, [])).toEqual([]);
      expect(readMigrations(folder({}))).toEqual([]);
    } finally {
      await fresh.drop();
    }
  });

  it("reads the database URL from the environment, with the development database as the default", () => {
    expect(databaseUrl({})).toBe(DEFAULT_DATABASE_URL);
    expect(databaseUrl({ DATABASE_URL: "postgres://x@y/z" })).toBe("postgres://x@y/z");
  });

  it("gives each test database its own name, and drops it", async () => {
    const a = await testDatabase();
    const b = await testDatabase();
    expect(a.name).not.toBe(b.name);
    expect(a.url).toContain(a.name);
    await a.drop();
    await b.drop();
    const left = await db.pool.query("SELECT 1 FROM pg_database WHERE datname = ANY($1)", [[a.name, b.name]]);
    expect(left.rowCount).toBe(0);
  });

  it("waits for a connection that is still closing before dropping, so it isn't killed with an error", async () => {
    const fresh = await testDatabase(undefined, { migrated: false });
    const late = new pg.Client({ connectionString: fresh.url });
    const errors: unknown[] = [];
    late.on("error", (error) => errors.push(error));
    await late.connect();
    const dropping = fresh.drop();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await late.end();
    await dropping;
    expect(errors).toEqual([]);
    expect((await db.pool.query("SELECT 1 FROM pg_database WHERE datname = $1", [fresh.name])).rowCount).toBe(0);
  });

  it("still drops the database when a connection never closes, forcing it after the wait", async () => {
    const fresh = await testDatabase(undefined, { migrated: false });
    const stuck = new pg.Client({ connectionString: fresh.url });
    const errors: Array<{ code?: string }> = [];
    stuck.on("error", (error) => errors.push(error as { code?: string }));
    await stuck.connect();
    await fresh.drop({ waitMs: 100 });
    expect((await db.pool.query("SELECT 1 FROM pg_database WHERE datname = $1", [fresh.name])).rowCount).toBe(0);
    await vi.waitFor(() => expect(errors[0]).toMatchObject({ code: "57P01" }));
  });
});

describe("edge cases, a connection lost (decision 0151)", () => {
  it("goes on after one is lost idle, or held with nothing asked of it, and says so without the process ending", async () => {
    const own = await testDatabase();
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const pool = newPool(own.url, 2);
    try {
      const pid = async (c: { query: pg.Pool["query"] }) => (await c.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      const idle = await pid(pool);
      await own.pool.query("SELECT pg_terminate_backend($1)", [idle]);
      await vi.waitFor(() => expect(said).toHaveBeenCalledWith(expect.stringContaining("database: a connection was lost")));
      const held = await pool.connect();
      // Nothing here listens to it, as nothing does in a service.
      await own.pool.query("SELECT pg_terminate_backend($1)", [await pid(held as never)]);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await expect(held.query("SELECT 1")).rejects.toThrow();
      held.release(true);
      expect(await pid(pool)).not.toBe(idle);
    } finally {
      said.mockRestore();
      await pool.end();
      await own.drop();
    }
  });
});
