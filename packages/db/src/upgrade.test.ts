import { describe, expect, it } from "vitest";
import { migrate, MigrationError, readMigrations, type Migration } from "./index.ts";
import { added, contents, growTo, lost, OLD_ID_WORKSPACE, STATUS, STOPS, STUDIO, tablesOf, VERSIONS, type Contents, type Version } from "./older-database.ts";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * One realistic database taken from each past version to the newest (decision 0136). Each migration has a test of its
 * own; these find what only shows when all of them run over rows that have been there since the beginning. Whatever an
 * upgrade takes away or rewrites is listed in LOSSES, with why: a new migration that touches old rows fails here until
 * someone has said so.
 */

/** Each line an upgrade may lose, and the migration that means it. */
const LOSSES: Array<{ line: string; by: string }> = [
  // Links' secrets moved to a table that is never synced.
  { line: "app.page_link.token_hash: column gone", by: "0008" },
  // M1's sign-in went, its members' names kept in app.legacy_member.
  { line: "app.member: table gone", by: "0012" },
  { line: "app.session: table gone", by: "0012" },
  { line: "app.invite i_m1: row gone", by: "0012" },
  { line: `app.invite_redemption ${"4".repeat(64)}: row gone`, by: "0012" },
  // A guest has a database's rows with the database.
  { line: "app.guest_page u_gus:r_first: row gone", by: "0016" },
  // `kind` says it instead, and how long versions are kept comes from the plan.
  { line: "page_bodies.page_history.repaired: column gone", by: "0024" },
  { line: "page_bodies.page_history.expires_at: column gone", by: "0035" },
  // Its key grew a column, and the row is there under the new key.
  { line: "app.ai_month_total 2026-12-01: row gone", by: "0037" },
  // A Private import's records are under their owner's key, with their rows.
  { line: `app.import_item ${STUDIO}|Private export|Diary.md: row gone`, by: "0045" },
  { line: `app.import_item ${STUDIO}|Private export|Own.csv: row gone`, by: "0045" },
  { line: 'app.import_row r_own: source_key was "Private export", now "Private export\\u001fprivate\\u001fu_mel"', by: "0045" },
];
/** The stop at which rows a line is about were first there. */
const BEGAN: Array<[RegExp, string]> = [
  [/guest_page/, "0015"],
  [/import_/, "0020"],
  [/ai_month_total/, "0034"],
  [/invite/, "0009"],
];
const began = (line: string): string => BEGAN.find(([re]) => re.test(line))?.[1] ?? "0000";
const expected = (stop: string): string[] =>
  LOSSES.filter(({ line, by }) => by > stop && began(line) <= stop)
    .map((l) => l.line)
    .sort();

const newest = readMigrations();
const after = (stop: string) => newest.filter((m) => m.id.slice(0, 4) > stop).map((m) => m.id);

/** A database at `version`, for `use`, and dropped after. */
async function at<T>(version: Version | (string & {}), use: (db: TestDatabase, before: Contents) => Promise<T>): Promise<T> {
  const db = await testDatabase(undefined, { migrated: false, max: 4 });
  try {
    await growTo(db.pool, version);
    return await use(db, await contents(db.pool));
  } finally {
    await db.drop();
  }
}
const one = async <T>(db: TestDatabase, sql: string, values: unknown[] = []): Promise<T> => (await db.pool.query(sql, values)).rows[0] as T;

/** Every table's columns, constraints, indexes and triggers, and what PowerSync is sent. */
async function shape(db: TestDatabase): Promise<string[]> {
  const { rows } = await db.pool.query<{ line: string }>(
    `SELECT format('column %s.%s %s %s %s %s', table_schema, table_name, column_name, data_type, is_nullable, column_default) AS line FROM information_schema.columns WHERE table_schema = ANY ($1)
     UNION ALL SELECT format('constraint %s %s %s', conrelid::regclass, conname, pg_get_constraintdef(c.oid)) FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace WHERE n.nspname = ANY ($1)
     UNION ALL SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = ANY ($1)
     UNION ALL SELECT 'trigger ' || pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class r ON r.oid = t.tgrelid JOIN pg_namespace n ON n.oid = r.relnamespace WHERE NOT tgisinternal AND n.nspname = ANY ($1)
     UNION ALL SELECT format('published %s.%s', schemaname, tablename) FROM pg_publication_tables WHERE pubname = 'powersync'
     ORDER BY 1`,
    [["app", "auth", "page_bodies", "meta"]],
  );
  return rows.map((r) => r.line);
}

describe("positive", () => {
  it.each(STOPS)("takes a database left at migration %s to the newest version, losing only what a migration means to", async (stop) => {
    await at(stop, async (db, before) => {
      expect([...before.values()].reduce((n, rows) => n + rows.size, 0)).toBeGreaterThan(20);
      expect(await migrate(db.pool)).toEqual(after(stop));
      const now = await contents(db.pool);
      expect(lost(before, now)).toEqual(expected(stop));
      // What it added, for someone to read: a new line here is a value or row that a migration gives to old work.
      expect(added(before, now)).toMatchSnapshot();
    });
  });

  it("keeps, under their new names, the rows that moved", async () => {
    await at("m6", async (db) => {
      await migrate(db.pool);
      const legacy = await db.pool.query("SELECT id, workspace_id, name, account_id FROM app.legacy_member ORDER BY id");
      expect(legacy.rows).toEqual([
        { id: "u_early", workspace_id: STUDIO, name: "Early Bird", account_id: "u_mel" },
        { id: "u_late", workspace_id: STUDIO, name: "Late Comer", account_id: null },
        { id: "u_øst", workspace_id: OLD_ID_WORKSPACE, name: "Øst", account_id: null },
      ]);
      expect((await db.pool.query("SELECT pool, micros::int FROM app.ai_month_total ORDER BY pool")).rows).toEqual([{ pool: "all", micros: 1100 }, { pool: "us", micros: 1100 }]);
      expect((await db.pool.query("SELECT path, page_id FROM app.import_item WHERE source_key = $1 ORDER BY path", ["Private export\u001fprivate\u001fu_mel"])).rows).toEqual([
        { path: "Diary.md", page_id: "p_diary" },
        { path: "Own.csv", page_id: "d_own" },
      ]);
      expect((await db.pool.query("SELECT page_id, kind FROM page_bodies.page_history ORDER BY taken_at")).rows).toEqual([
        { page_id: "p_plan", kind: "edits" },
        { page_id: "p_notes", kind: "repair" },
        { page_id: "p_plan", kind: "restore" },
      ]);
    });
  });

  it("fills in what a later version expects of rows from before it", async () => {
    await at("m1", async (db) => {
      await migrate(db.pool);
      expect((await db.pool.query("SELECT id, name FROM app.workspace_member WHERE workspace_id = $1 ORDER BY id", [STUDIO])).rows).toEqual([
        { id: `u_ann:${STUDIO}`, name: "Ann" },
        { id: `u_gus:${STUDIO}`, name: "Gus" },
        { id: `u_mel:${STUDIO}`, name: "Mél 李" },
        { id: `u_olu:${STUDIO}`, name: "Olu" },
        { id: `u_rae:${STUDIO}`, name: null },
      ]);
      expect(await one(db, "SELECT workspace_id FROM app.page_share")).toEqual({ workspace_id: STUDIO });
      expect(await one(db, "SELECT owner_removed, kind FROM app.page WHERE id = 'p_left'")).toEqual({ owner_removed: true, kind: "page" });
      expect(await one(db, "SELECT kind FROM app.guest_page WHERE id = 'u_gus:p_shared'")).toEqual({ kind: "page" });
      // AI stays off where nobody has chosen it, and nobody's plan shrinks.
      expect((await db.pool.query("SELECT DISTINCT s.ai_enabled, p.plan, p.source FROM app.ai_setting s JOIN app.workspace_plan p USING (workspace_id)")).rows).toEqual([{ ai_enabled: false, plan: "team", source: "comped" }]);
      // Every page waits to be read for search.
      expect(await one(db, "SELECT (SELECT count(*) FROM app.page_text_due) = (SELECT count(*) FROM app.page WHERE workspace_id = ANY ($1)) AS all", [[STUDIO, OLD_ID_WORKSPACE]])).toEqual({ all: true });
    });
  });

  it("gives a guest each shared database once, without its rows, and the relation between two of them", async () => {
    await at("m3", async (db) => {
      await migrate(db.pool);
      expect((await db.pool.query("SELECT page_id, kind FROM app.guest_page WHERE user_id = 'u_gus' ORDER BY page_id")).rows).toEqual([
        { page_id: "d_areas", kind: "database" },
        { page_id: "d_tasks", kind: "database" },
        { page_id: "p_blank", kind: "page" },
        { page_id: "p_shared", kind: "page" },
      ]);
      expect((await db.pool.query("SELECT rtrim(property_id, '0') AS property FROM app.guest_relation WHERE user_id = 'u_gus' ORDER BY 1")).rows).toEqual([{ property: "p_area" }, { property: "p_next" }]);
    });
  });

  it("ends with the same tables, rules and published rows as a new database", async () => {
    const fresh = await testDatabase();
    try {
      const wanted = await shape(fresh);
      expect(wanted.length).toBeGreaterThan(500);
      await at("m1", async (db) => {
        await migrate(db.pool);
        expect(await shape(db)).toEqual(wanted);
      });
    } finally {
      await fresh.drop();
    }
  });
});

describe("negative", () => {
  it("leaves every row as it was when a migration fails part way, and goes on from there once it's put right", async () => {
    await at("m5", async (db) => {
      const stop = newest.findIndex((m) => m.id.startsWith("0036"));
      const broken: Migration[] = newest.map((m, i) => (i === stop ? { ...m, sql: `UPDATE app.page SET title = 'half done';\n${m.sql}\nSELECT 1 / 0;`, checksum: "broken" } : m));
      await expect(migrate(db.pool, broken)).rejects.toThrow(/0036_stripe failed: division by zero/);
      const between = await contents(db.pool);
      expect(between.get("app.page")!.get("p_plan")!["title"]).toBe("Plan");
      expect(between.has("app.workspace_plan")).toBe(true);
      expect(between.has("app.billing_customer")).toBe(false);
      // What 0035 and earlier did stays, and only the rest runs.
      expect(await migrate(db.pool)).toEqual(newest.slice(stop).map((m) => m.id));
      expect(lost(between, await contents(db.pool)).filter((l) => !l.includes("Private export"))).toEqual([]);
    });
  });

  it("doesn't grow a database to a version nobody wrote rows for", async () => {
    await expect(at("0010", async () => {})).rejects.toThrow("no server's rows for 0010");
  });

  it("refuses a database a newer server has already upgraded, and touches nothing", async () => {
    await at("m7", async (db, before) => {
      const older = newest.filter((m) => m.id.slice(0, 4) < VERSIONS.m7);
      await expect(migrate(db.pool, older)).rejects.toThrow(MigrationError);
      expect(lost(before, await contents(db.pool))).toEqual([]);
    });
  });

  it("would notice a table, a column, a row or a value lost", async () => {
    await at("m1", async (db, before) => {
      await db.pool.query("UPDATE app.page SET title = 'Rewritten' WHERE id = 'p_plan'");
      await db.pool.query("DELETE FROM app.page_link WHERE id = 'l_gone'");
      await db.pool.query("DELETE FROM app.code_request");
      await db.pool.query("ALTER TABLE app.page DROP COLUMN icon");
      await db.pool.query("DROP TABLE page_bodies.page_history");
      expect(lost(before, await contents(db.pool))).toEqual([
        expect.stringMatching(/^app\.code_request \{.*: row gone$/),
        'app.page p_plan: title was "Plan", now "Rewritten"',
        "app.page.icon: column gone",
        "app.page_link l_gone: row gone",
        "app.page_link_token l_gone: row gone",
        "page_bodies.page_history: table gone",
      ]);
    });
  });

  it("would notice a column gone from a table with no rows, and what was put in a new one", async () => {
    await at("m5", async (db, before) => {
      await db.pool.query('ALTER TABLE auth.account DROP COLUMN "idToken"');
      await db.pool.query("ALTER TABLE app.favorite ADD COLUMN made timestamptz DEFAULT now()");
      await db.pool.query("INSERT INTO app.favorite (id, user_id, workspace_id, page_id, sort_key, made) VALUES ('u_ann:p_plan', 'u_ann', $1, 'p_plan', 'z', '2020-01-01')", [STUDIO]);
      const now = await contents(db.pool);
      expect(before.get("auth.account")!.size).toBe(0);
      expect(lost(before, now)).toEqual(["auth.account.idToken: column gone"]);
      expect(added(before, now).filter((l) => /made|new row/.test(l))).toEqual([
        "app.favorite (a new row) created_at = now (1)",
        'app.favorite (a new row) made = "2020-01-01T00:00:00+00:00" (1)',
        'app.favorite (a new row) page_id = "p_plan" (1)',
        'app.favorite (a new row) sort_key = "z" (1)',
        'app.favorite (a new row) user_id = "u_ann" (1)',
        'app.favorite (a new row) workspace_id = "w_studio" (1)',
        "app.favorite made = now (3)",
      ]);
    });
  });
});

describe("edge cases", () => {
  it("changes nothing when it runs again", async () => {
    await at("m3", async (db) => {
      await migrate(db.pool);
      const once = await contents(db.pool);
      expect(await migrate(db.pool)).toEqual([]);
      expect([...(await contents(db.pool))]).toEqual([...once]);
    });
  });

  it("upgrades once when two servers start together", async () => {
    await at("m2", async (db, before) => {
      const ran = await Promise.all([migrate(db.pool), migrate(db.pool)]);
      expect(ran.flat()).toEqual(after(VERSIONS.m2));
      expect(ran.some((r) => r.length === 0)).toBe(true);
      expect(lost(before, await contents(db.pool))).toEqual(expected(VERSIONS.m2));
    });
  });

  it("leaves every old row able to be written again, but a workspace whose id no longer passes", async () => {
    // A rule added NOT VALID spares old rows until the next change to one, which then fails for whoever made it.
    await at("m7", async (db) => {
      await migrate(db.pool);
      const before = await contents(db.pool);
      const refused: string[] = [];
      let written = 0;
      for (const { name } of await tablesOf(db.pool)) {
        // Every column to itself, so each rule and each trigger on a column runs.
        const { columns } = await one<{ columns: string }>(
          db,
          "SELECT string_agg(format('%1$I = %1$I', attname), ', ') AS columns FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped AND attidentity = '' AND attgenerated = ''",
          [name],
        );
        const { rows } = await db.pool.query<{ at: string }>(`SELECT ctid::text AS at FROM ${name}`);
        for (const { at: row } of rows) {
          await db.pool.query(`UPDATE ${name} SET ${columns} WHERE ctid = $1::tid`, [row]).then(
            (r) => (written += r.rowCount!),
            (e: Error) => refused.push(`${name}: ${e.message}`),
          );
        }
      }
      expect(written).toBeGreaterThan(150);
      expect(refused).toEqual(['app.workspace: new row for relation "workspace" violates check constraint "workspace_id_ascii"']);
      expect(lost(before, await contents(db.pool))).toEqual([]);
    });
  });

  it("keeps the longest title, an empty one, and values in any script", async () => {
    await at("m5", async (db) => {
      await migrate(db.pool);
      expect(await one(db, "SELECT length(title) AS long, (SELECT title FROM app.page WHERE id = 'p_blank') AS blank FROM app.page WHERE id = 'p_long'")).toEqual({ long: 2000, blank: "" });
      expect(await one(db, "SELECT cells, unconverted FROM app.row_values WHERE id = 'r_first'")).toEqual({ cells: { [STATUS]: "o_todo" }, unconverted: { [STATUS]: { type: "text", value: "Later, maybe" } } });
      expect(await one(db, "SELECT excerpt = repeat('字', 300) AS whole FROM app.notification WHERE id = 'n_read'")).toEqual({ whole: true });
    });
  });
});
