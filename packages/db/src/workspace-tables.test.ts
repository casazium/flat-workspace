import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testDatabase, type TestDatabase } from "./testing.ts";

/**
 * Which workspace each row belongs to (decision 0192). Every table that holds what a workspace holds names it in a
 * `workspace_id` of its own that is never empty, so that a workspace could one day live in a database of its own.
 * A new table that doesn't is listed here with a reason, or this fails. Read from the database that the migrations make.
 */

/** Not a workspace's: a person's account, or the server's own. */
const NOT_WORKSPACE_DATA: Lists[string] = {
  "app.workspace": "the workspace itself",
  "auth.user": "a person's account",
  "auth.account": "how a person signs in",
  "auth.session": "a person's sign-ins",
  "auth.verification": "sign-in codes",
  "auth.rate_limit": "limits on signing in",
  "app.profile": "a person's name, copied to each membership",
  "app.code_request": "limits on sign-in codes, by address",
  "app.link_preview_request": "a limit on one person, whichever workspace they are in",
  "app.oauth_client": "apps that registered with the server",
  "app.ai_month_total": "what the whole server spent on hosted AI",
  "app.api_call_count": "calls by token or address, for limits",
  "app.stripe_event": "events already handled",
  "meta.terms_acceptance": "what a person accepted",
  "meta.restore_notice": "whom a restore was told to",
  "meta.backup_run": "the server's backups",
  "meta.mail_alert": "what the operator was told",
  "meta.mail_count": "how much email the server sent",
  "meta.migration": "which migrations ran",
};
/** A workspace's, and rightly without a `workspace_id` that is always there. */
const SPECIAL: Lists[string] = {
  "app.write_ledger": "one upload may change several workspaces",
  "app.ai_billed": "a billing record outlives its workspace, so its workspace_id can be empty",
};
/** A workspace's, made before the rule. Take one off when its table is given a `workspace_id`; add none. */
const KNOWN_GAPS: Lists[string] = {
  "page_bodies.page_body": "through its page",
  "page_bodies.page_update": "through its page",
  "page_bodies.page_history": "through its page",
  "page_bodies.page_author": "through its page",
  "app.page_mention": "through its page",
  "app.attachment_shown": "through its page and its file",
  "app.import_file": "through its import",
  "app.import_made": "through its import",
  "app.invite_redemption": "through its invite",
  "app.oauth_grant_token": "through its connection",
  "app.page_link_token": "through its link",
  "app.database_text_due": "through its database",
  "app.page_text_changed": "through its page or database",
};
const MOST_GAPS = 13;
const LISTS: Lists = { NOT_WORKSPACE_DATA, SPECIAL, KNOWN_GAPS };

type Lists = Record<string, Record<string, string>>;
type Table = { name: string; column: "missing" | "nullable" | "there" };

const tablesOf = async (pool: pg.Pool): Promise<Table[]> =>
  (
    await pool.query<Table>(
      `SELECT n.nspname || '.' || c.relname AS name, CASE WHEN a.attname IS NULL THEN 'missing' WHEN a.attnotnull THEN 'there' ELSE 'nullable' END AS "column"
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'workspace_id'
        WHERE c.relkind IN ('r', 'p') AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%' ORDER BY 1`,
    )
  ).rows;

/** Foreign keys out of tables that aren't sign-in's own, to anything of sign-in's but a user's id. */
const linksToSignIn = async (pool: pg.Pool): Promise<string[]> =>
  (
    await pool.query<{ link: string }>(
      `SELECT fn.nspname || '.' || f.relname || ' to ' || tn.nspname || '.' || t.relname || '(' || string_agg(a.attname, ', ' ORDER BY a.attnum) || ')' AS link
         FROM pg_constraint k JOIN pg_class f ON f.oid = k.conrelid JOIN pg_namespace fn ON fn.oid = f.relnamespace
         JOIN pg_class t ON t.oid = k.confrelid JOIN pg_namespace tn ON tn.oid = t.relnamespace
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY (k.confkey)
        WHERE k.contype = 'f' AND tn.nspname = 'auth' AND fn.nspname <> 'auth' GROUP BY k.oid, fn.nspname, f.relname, tn.nspname, t.relname ORDER BY 1`,
    )
  ).rows.map((r) => r.link).filter((link) => !link.endsWith(" to auth.user(id)"));

/** What is wrong with the tables, given the lists: nothing, when each is right or has a reason. */
function problemsOf(tables: readonly Table[], lists: Lists): string[] {
  const listed = Object.entries(lists).flatMap(([list, entries]) => Object.entries(entries).map(([name, reason]) => ({ list, name, reason })));
  const at = new Map(tables.map((t) => [t.name, t.column]));
  return [
    ...tables.filter((t) => t.column !== "there" && !listed.some((l) => l.name === t.name)).map((t) => `${t.name}: its workspace_id ${t.column === "missing" ? "is missing" : "can be empty"}; add one that is NOT NULL, or list the table with a reason`),
    ...listed.flatMap(({ list, name, reason }, i) => [
      ...(reason.trim() === "" ? [`${name}: no reason in ${list}`] : []),
      ...(at.has(name) ? [] : [`${name}: in ${list}, but there is no such table`]),
      ...(at.get(name) === "there" ? [`${name}: has its workspace_id now; take it off ${list}`] : []),
      ...(listed.findIndex((l) => l.name === name) < i ? [`${name}: listed twice`] : []),
    ]),
  ];
}

let db: TestDatabase;
/** One for the tables made here, so that no test sees another's. */
let made: TestDatabase;
beforeAll(async () => {
  [db, made] = await Promise.all([testDatabase(), testDatabase(undefined, { migrated: false })]);
  await made.pool.query(`CREATE SCHEMA auth; CREATE SCHEMA app; CREATE SCHEMA later;
    CREATE TABLE auth."user" (id text PRIMARY KEY, email text UNIQUE); CREATE TABLE auth.session (id text PRIMARY KEY, "userId" text REFERENCES auth."user" (id))`);
});
afterAll(async () => {
  await Promise.all([db.drop(), made.drop()]);
});
const OWN = { accounts: { "auth.user": "an account", "auth.session": "a sign-in" } };
/** The problems once `sql` has made its tables, which are gone again after. */
async function after(sql: string, lists: Lists = OWN): Promise<string[]> {
  const client = await made.pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(sql);
    const pool = client as unknown as pg.Pool;
    return [...problemsOf(await tablesOf(pool), lists), ...(await linksToSignIn(pool))];
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

describe("positive", () => {
  it("finds every table of the migrated database with a workspace_id that is never empty, or listed with a reason", async () => {
    const tables = await tablesOf(db.pool);
    // The tables were really read, in each schema.
    expect(tables.length).toBeGreaterThan(80);
    expect(new Set(tables.map((t) => t.name.split(".")[0]))).toEqual(new Set(["app", "auth", "meta", "page_bodies"]));
    expect(problemsOf(tables, LISTS)).toEqual([]);
  });

  it("finds no workspace table that refers to anything of sign-in's but a user's id", async () => {
    expect(await linksToSignIn(db.pool)).toEqual([]);
  });

  it("takes a new table that names its workspace, and one that is listed", async () => {
    expect(await after("CREATE TABLE app.note (id text, workspace_id text NOT NULL, by text REFERENCES auth.\"user\" (id))")).toEqual([]);
    expect(await after("CREATE TABLE app.note (id text)", { ...OWN, more: { "app.note": "a note to the operator" } })).toEqual([]);
  });
});

describe("negative", () => {
  it("refuses a new table without a workspace_id, or with one that can be empty", async () => {
    expect(await after("CREATE TABLE app.note (id text)")).toEqual(["app.note: its workspace_id is missing; add one that is NOT NULL, or list the table with a reason"]);
    expect(await after("CREATE TABLE app.note (id text, workspace_id text)")).toEqual(["app.note: its workspace_id can be empty; add one that is NOT NULL, or list the table with a reason"]);
  });

  it("refuses a listing with no reason, for no table, twice, or no longer needed", async () => {
    const named = "CREATE TABLE app.note (id text, workspace_id text NOT NULL)";
    expect(await after("CREATE TABLE app.note (id text)", { ...OWN, more: { "app.note": "  " } })).toEqual(["app.note: no reason in more"]);
    expect(await after("SELECT 1", { ...OWN, more: { "app.gone": "was here" } })).toEqual(["app.gone: in more, but there is no such table"]);
    expect(await after(named, { ...OWN, more: { "app.note": "once had none" } })).toEqual(["app.note: has its workspace_id now; take it off more"]);
    expect(await after("SELECT 1", { ...OWN, more: { "auth.user": "again" } })).toEqual(["auth.user: listed twice"]);
  });

  it("refuses a link to a sign-in, or to a user by anything but the id", async () => {
    expect(await after("CREATE TABLE app.note (workspace_id text NOT NULL, s text REFERENCES auth.session (id))")).toEqual(["app.note to auth.session(id)"]);
    expect(await after('CREATE TABLE app.note (workspace_id text NOT NULL, e text REFERENCES auth."user" (email))')).toEqual(["app.note to auth.user(email)"]);
  });
});

describe("edge cases", () => {
  it("lets the known gaps shrink and never grow", () => {
    expect(Object.keys(KNOWN_GAPS).length, "a new table names its workspace; lower MOST_GAPS as gaps close").toBe(MOST_GAPS);
  });

  it("reads tables in a new schema, partitioned ones and ones with odd names", async () => {
    const problems = await after('CREATE TABLE later.a (id text); CREATE TABLE app.b (id int) PARTITION BY RANGE (id); CREATE TABLE app."pg_like Name" (id text); CREATE TABLE app.c (id text, "Workspace_ID" text NOT NULL)');
    expect(problems.map((p) => p.split(":")[0])).toEqual(["app.b", "app.c", "app.pg_like Name", "later.a"]);
  });

  it("doesn't take a dropped column for one that is there, nor a view for a table", async () => {
    expect(await after("CREATE TABLE app.note (id text, workspace_id text NOT NULL); ALTER TABLE app.note DROP COLUMN workspace_id")).toHaveLength(1);
    expect(await after('CREATE VIEW app.names AS SELECT id FROM auth."user"')).toEqual([]);
  });

  it("finds nothing wrong with no tables and no lists, and leaves nothing behind after a failure", async () => {
    expect(problemsOf([], {})).toEqual([]);
    await expect(after("CREATE TABLE app.note (id text); SELECT nothing_here")).rejects.toThrow(/nothing_here/);
    expect(await after("SELECT 1")).toEqual([]);
  });
});
