import type pg from "pg";
import { migrate, readMigrations } from "./index.ts";

/**
 * A database that grew up with the product, for tests of upgrades (decision 0136): one small workspace, "Studio", with
 * rows as each version's server wrote them, including the unusual ones real use leaves behind. `growTo` stops at a
 * version, as a server that hasn't been updated since; migrating from there is what its next update does.
 *
 * Rows are written with the columns their own version had. Never change a seed because a later migration refuses it:
 * that refusal is what somebody's update would meet. Add a version at the end instead, when tables are added.
 */

/** Versions by the last migration each had: M2's end, M3 with M4, M5 with favorites, M6 and M7. */
export const VERSIONS = { m1: "0009", m2: "0014", m3: "0020", m5: "0026", m6: "0034", m7: "0047" } as const;
export type Version = keyof typeof VERSIONS;

export const STUDIO = "w_studio";
/** A workspace id from before migration 0010 asked for printable ASCII; it kept its id. */
export const OLD_ID_WORKSPACE = "w_ærø";
/** The Tasks database's one property. */
export const STATUS = "p_status".padEnd(24, "0");
const [NEXT, AREA, SUM] = ["p_next", "p_area", "p_sum"].map((id) => id.padEnd(24, "0")) as [string, string, string];
const hex = (digit: string) => digit.repeat(64);
const hash32 = (byte: string) => `decode('${byte.repeat(32)}', 'hex')`;
const LONG_TITLE = "ÿ".repeat(2_000);
const said = (text: string) => JSON.stringify({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
/** The smallest Yjs update: an empty document. */
const EMPTY_BODY = "'\\x0000'";

type Query = (sql: string, values?: unknown[]) => Promise<unknown>;
const propertyOf = (id: string, name: string, rest: Record<string, unknown>) => JSON.stringify({ id, name, version: 1, deletedAt: null, ...rest });

/**
 * What each server wrote, by the last migration it had. Between the versions above there are more stops, wherever a
 * later migration fills in or removes rows that only a server from in between could have written.
 */
const SEEDS: Record<string, (q: Query) => Promise<void>> = {
  // M1's sign-in, M2's accounts, and a Private page whose owner left before a page said so (0007).
  "0006": async (q) => {
    await q(`INSERT INTO app.workspace (id, name, created_at) VALUES ('${STUDIO}', 'Studio', '2026-11-27T10:00:00Z'), ('${OLD_ID_WORKSPACE}', 'Ærø', '2026-11-27T10:00:00Z')`);
    await q(`INSERT INTO app.member (id, workspace_id, name) VALUES ('u_early', '${STUDIO}', 'Early Bird'), ('u_øst', '${OLD_ID_WORKSPACE}', 'Øst')`);
    await q(`INSERT INTO app.session (secret_hash, member_id, expires_at) VALUES ('${hex("1")}', 'u_early', '2026-12-30T00:00:00Z')`);
    await q(
      `INSERT INTO auth."user" (id, name, email, "emailVerified") SELECT 'u_' || n, '', n || '@example.test', true FROM unnest(ARRAY['olu', 'mel', 'ann', 'gus', 'rae']) AS n`,
    );
    await q(`INSERT INTO auth.session (id, "expiresAt", token, "updatedAt", "userId") VALUES ('s_olu', '2026-12-30T00:00:00Z', 'made-up-token', now(), 'u_olu')`);
    await q("INSERT INTO app.profile (user_id, name) VALUES ('u_olu', 'Olu'), ('u_mel', 'Mél 李'), ('u_ann', 'Ann'), ('u_gus', 'Gus')");
    await q(
      `INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at) VALUES
         ('${STUDIO}', 'u_olu', 'owner', NULL), ('${STUDIO}', 'u_mel', 'member', NULL), ('${STUDIO}', 'u_ann', 'member', NULL),
         ('${STUDIO}', 'u_gus', 'guest', NULL), ('${STUDIO}', 'u_rae', 'member', '2026-12-05T10:00:00Z'), ('${OLD_ID_WORKSPACE}', 'u_olu', 'owner', NULL)`,
    );
    await q(`INSERT INTO app.page (id, workspace_id, title, sort_key, scope, owner_id, created_by) VALUES ('p_left', '${STUDIO}', 'Left behind', 'a', 'private', 'u_rae', 'u_rae')`);
  },

  // The rest of M2 before M1's sign-in went: sections, shares, links and page text.
  "0009": async (q) => {
    await q(
      `INSERT INTO app.invite (id, workspace_id, secret_hash, max_uses, uses, expires_at, role, created_by) VALUES
         ('i_m1', '${STUDIO}', '${hex("2")}', 5, 1, '2026-12-30T00:00:00Z', NULL, NULL), ('i_open', '${STUDIO}', '${hex("3")}', NULL, 0, '2026-12-30T00:00:00Z', 'guest', 'u_olu')`,
    );
    await q(`INSERT INTO app.invite_redemption (secret_hash, invite_id, expires_at) VALUES ('${hex("4")}', 'i_m1', '2026-12-30T00:00:00Z'), ('${hex("5")}', 'i_open', '2026-12-30T00:00:00Z')`);
    await q(`INSERT INTO app.code_request (email_hash) VALUES ('${hex("6")}')`);
    await q(
      `INSERT INTO app.page (id, workspace_id, parent_id, title, icon, sort_key, trashed_at, created_by) VALUES
         ('p_plan', '${STUDIO}', NULL, 'Plan', '📄', 'a', NULL, 'u_olu'), ('p_notes', '${STUDIO}', 'p_plan', 'Notes', NULL, 'a', NULL, NULL),
         ('p_shared', '${STUDIO}', NULL, 'Shared', NULL, 'b', NULL, 'u_mel'), ('p_blank', '${STUDIO}', 'p_shared', '', NULL, 'a', NULL, 'u_rae'),
         ('p_long', '${STUDIO}', NULL, $1, NULL, 'b', NULL, 'u_mel'), ('p_binned', '${STUDIO}', NULL, 'Binned', NULL, 'c', '2026-12-04T10:00:00Z', 'u_mel'),
         ('p_under_binned', '${STUDIO}', 'p_binned', 'Under it', NULL, 'a', NULL, 'u_mel'), ('p_old_id', '${OLD_ID_WORKSPACE}', NULL, 'Færge', NULL, 'a', NULL, NULL)`,
      [LONG_TITLE],
    );
    await q(
      `INSERT INTO app.page (id, workspace_id, title, sort_key, scope, owner_id, created_by) VALUES
         ('p_diary', '${STUDIO}', 'Diary', 'a', 'private', 'u_mel', 'u_mel')`,
    );
    await q("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('p_shared', 'u_gus', 'edit')");
    await q(
      `INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, parent_id, sort_key) VALUES
         ('u_gus:p_shared', 'u_gus', 'p_shared', '${STUDIO}', 'edit', 'Shared', NULL, 'b'), ('u_gus:p_blank', 'u_gus', 'p_blank', '${STUDIO}', 'edit', '', 'p_shared', 'a')`,
    );
    await q(
      `INSERT INTO app.page_link (id, page_id, workspace_id, created_by, revoked_at) VALUES
         ('l_live', 'p_plan', '${STUDIO}', 'u_mel', NULL), ('l_gone', 'p_plan', '${STUDIO}', 'u_rae', '2026-12-05T10:00:00Z')`,
    );
    await q(`INSERT INTO app.page_link_token (link_id, token_hash) VALUES ('l_live', '${hex("7")}'), ('l_gone', '${hex("8")}')`);
    await q(`INSERT INTO page_bodies.page_body (page_id, snapshot) SELECT id, ${EMPTY_BODY} FROM app.page WHERE id <> 'p_blank'`);
    await q(`INSERT INTO page_bodies.page_update (page_id, update) VALUES ('p_plan', ${EMPTY_BODY}), ('p_plan', ${EMPTY_BODY})`);
    await q(
      `INSERT INTO page_bodies.page_history (page_id, taken_at, snapshot, expires_at, repaired, note) VALUES
         ('p_plan', '2026-12-03T10:00:00Z', ${EMPTY_BODY}, '2027-01-02T10:00:00Z', false, NULL),
         ('p_notes', '2026-12-03T11:00:00Z', ${EMPTY_BODY}, '2027-01-02T10:00:00Z', true, '["a block was removed"]')`,
    );
    await q(`INSERT INTO app.write_ledger (user_id, install_id, op_id, hash, status) VALUES ('u_mel', 'd_mel', 'o_1', '${hex("9")}', 'applied'), ('u_mel', 'd_mel', 'o_2', '${hex("a")}', 'rejected:forbidden')`);
  },

  // Someone who joined after M1's names were copied (0011), and before its tables went (0012).
  "0011": async (q) => {
    await q(`INSERT INTO app.member (id, workspace_id, name) VALUES ('u_late', '${STUDIO}', 'Late Comer')`);
  },

  // Between M1's removal and databases: nothing new in kind, so a page more.
  "0014": async (q) => {
    await q(`INSERT INTO app.page (id, workspace_id, title, sort_key, created_by) VALUES ('p_m2', '${STUDIO}', 'Second milestone', 'd', 'u_ann')`);
    await q("UPDATE app.legacy_member SET account_id = 'u_mel' WHERE id = 'u_early'");
  },

  // Databases, two of them linked and shared with a guest before databases synced to guests whole (0016): a guest row
  // didn't say what it was of, and there was one for each of a database's rows.
  "0015": async (q) => {
    await q(
      `INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key, kind, created_by) VALUES
         ('d_tasks', '${STUDIO}', NULL, 'Tasks', 'e', 'database', 'u_olu'), ('r_first', '${STUDIO}', 'd_tasks', 'First', 'a', 'row', 'u_olu'),
         ('r_empty', '${STUDIO}', 'd_tasks', '', 'b', 'row', 'u_rae'), ('d_areas', '${STUDIO}', NULL, 'Areas', 'f', 'database', 'u_mel')`,
    );
    for (const [id, name, rest] of [
      [STATUS, "Status", { type: "select", options: [{ id: "o_todo", name: "To do" }] }],
      [NEXT, "Next", { type: "relation", targetDatabaseId: "d_tasks" }],
      [AREA, "Area", { type: "relation", targetDatabaseId: "d_areas" }],
      [SUM, "Sum", { type: "formula" }],
    ] as const) {
      await q("INSERT INTO app.database_property (id, database_id, position, property) VALUES ($1, 'd_tasks', $2, $3)", [id, name, propertyOf(id, name, rest)]);
    }
    await q("INSERT INTO app.formula_definition (id, database_id, source, rev, updated_by) VALUES ($1, 'd_tasks', '1 + 1', 2, 'u_olu')", [SUM]);
    await q("INSERT INTO app.property_conflicts (id, workspace_id, property_id, author_id, source, language_version, base_rev) VALUES ('x_lost', $1, $2, 'u_mel', '2 + 2', 1, 1)", [STUDIO, SUM]);
    await q("INSERT INTO app.page_share (page_id, user_id, level) VALUES ('d_tasks', 'u_gus', 'view'), ('d_areas', 'u_gus', 'view')");
    await q(
      `INSERT INTO app.guest_page (id, user_id, page_id, workspace_id, level, title, parent_id, sort_key) VALUES
         ('u_gus:d_tasks', 'u_gus', 'd_tasks', '${STUDIO}', 'view', 'Tasks', NULL, 'e'), ('u_gus:r_first', 'u_gus', 'r_first', '${STUDIO}', 'view', 'First', 'd_tasks', 'a'),
         ('u_gus:d_areas', 'u_gus', 'd_areas', '${STUDIO}', 'view', 'Areas', NULL, 'f')`,
    );
  },

  // A Private database, views and values; files; imports into the workspace and into a Private section.
  "0020": async (q) => {
    await q(
      `INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key, kind, scope, owner_id, created_by) VALUES
         ('d_own', '${STUDIO}', NULL, 'Own', 'b', 'database', 'private', 'u_mel', 'u_mel'), ('r_own', '${STUDIO}', 'd_own', 'Mine', 'a', 'row', 'private', 'u_mel', 'u_mel')`,
    );
    await q("INSERT INTO app.database_view (id, database_id, position, view) VALUES ('v_tasks', 'd_tasks', 'a', $1)", [
      JSON.stringify({ id: "v_tasks", databaseId: "d_tasks", name: "Table", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] }),
    ]);
    await q("INSERT INTO app.row_values (id, database_id, cells, unconverted) VALUES ('r_first', 'd_tasks', $1, $2), ('r_empty', 'd_tasks', '{}', '{}'), ('r_own', 'd_own', '{}', '{}')", [
      JSON.stringify({ [STATUS]: "o_todo" }),
      JSON.stringify({ [STATUS]: { type: "text", value: "Later, maybe" } }),
    ]);
    await q("INSERT INTO app.relation_edge (id, database_id, property_id, from_row, to_row) VALUES ('e_1', 'd_tasks', $1, 'r_first', 'r_empty')", [NEXT]);
    await q(
      `INSERT INTO app.attachment (id, workspace_id, page_id, content_hash, size, media_type, name, created_by) VALUES
         ('a_0123456789abcdef', '${STUDIO}', 'p_plan', '${hex("b")}', 1234, 'image/png', 'Kort over Ærø.png', 'u_mel'), ('a_fedcba9876543210', '${STUDIO}', 'p_binned', '${hex("c")}', 0, 'application/octet-stream', 'empty', NULL)`,
    );
    await q(
      `INSERT INTO app.import_job (id, workspace_id, created_by, destination, source_key, state, cursor, batches, finished_at) VALUES
         ('j_0123456789abcdef', '${STUDIO}', 'u_mel', 'top', 'Export', 'done', 2, 2, '2026-12-11T10:00:00Z'), ('j_fedcba9876543210', '${STUDIO}', 'u_mel', 'private', 'Export', 'failed', 0, 2, '2026-12-11T10:00:00Z')`,
    );
    const item = (source: string, path: string, kind: string, page: string, columns: string | null) =>
      q("INSERT INTO app.import_item (workspace_id, source_key, path, kind, page_id, job_id, output_hash, columns) VALUES ($1, $2, $3, $4, $5, 'j_0123456789abcdef', 'h', $6)", [STUDIO, source, path, kind, page, columns]);
    await item("Export", "Notes.md", "page", "p_notes", null);
    await item("Private export", "Diary.md", "page", "p_diary", null);
    await item("Private export", "Own.csv", "database", "d_own", "{}");
    await q(`INSERT INTO app.import_row (workspace_id, source_key, path, page_id, position, title, cells) VALUES ('${STUDIO}', 'Private export', 'Own.csv', 'r_own', 0, 'Mine', '{}')`);
  },

  // Comments, and notifications from before anything was emailed (0023).
  "0022": async (q) => {
    await q(
      `INSERT INTO app.comment_thread (id, page_id, block_id, quote, created_by, created_at, resolved_at, resolved_by) VALUES
         ('t_first', 'p_plan', 'b_1', 'Launch', 'u_mel', '2026-12-06T09:00:00Z', NULL, NULL), ('t_done', 'p_shared', 'b_2', '', 'u_rae', '2026-12-06T09:00:00Z', '2026-12-06T10:00:00Z', 'u_olu')`,
    );
    await q("INSERT INTO app.comment (id, thread_id, author_id, body, created_at) VALUES ('c_first', 't_first', 'u_mel', $1, '2026-12-06T09:00:00Z'), ('c_done', 't_done', NULL, $2, '2026-12-06T09:00:00Z')", [said("When?"), said("Done.")]);
    await q(`INSERT INTO app.notification (id, user_id, workspace_id, page_id, kind, thread_id, comment_id, block_id, actor_id, excerpt) VALUES ('n_first', 'u_olu', '${STUDIO}', 'p_plan', 'new_thread', 't_first', 'c_first', 'b_1', 'u_mel', 'When?')`);
  },

  // Mentions, page history, email and Slack, favorites.
  "0026": async (q) => {
    await q("INSERT INTO page_bodies.page_author (page_id, client_id, from_clock, user_id) VALUES ('p_plan', 4294967295, 0, 'u_mel')");
    await q("INSERT INTO app.page_mention (page_id, client_id, clock, block_id, user_id, author_id) VALUES ('p_plan', 4294967295, 7, NULL, 'u_olu', 'u_mel')");
    await q(
      `INSERT INTO app.notification (id, user_id, workspace_id, page_id, kind, thread_id, comment_id, block_id, actor_id, excerpt, read_at) VALUES
         ('n_read', 'u_olu', '${STUDIO}', 'p_plan', 'mention', NULL, NULL, NULL, 'u_mel', $1, '2026-12-06T11:00:00Z')`,
      ["字".repeat(300)],
    );
    await q(`INSERT INTO app.notification_setting (id, user_id, workspace_id, email) VALUES ('u_mel:${STUDIO}', 'u_mel', '${STUDIO}', false)`);
    await q(`INSERT INTO app.notification_email (user_id, workspace_id, failures) VALUES ('u_olu', '${STUDIO}', 3)`);
    await q(`INSERT INTO app.slack_install (workspace_id, team_id, team_name, token, connected_by) VALUES ('${STUDIO}', 'T1', 'Studio team', 'sealed', 'u_olu')`);
    await q(`INSERT INTO page_bodies.page_history (page_id, taken_at, snapshot, expires_at, kind, title, authors) VALUES ('p_plan', '2026-12-08T10:00:00Z', ${EMPTY_BODY}, '2027-01-07T10:00:00Z', 'restore', 'Plan', '{u_mel,u_rae}')`);
    await q(
      `INSERT INTO app.favorite (id, user_id, workspace_id, page_id, sort_key) VALUES ('u_mel:p_plan', 'u_mel', '${STUDIO}', 'p_plan', 'a'), ('u_mel:p_binned', 'u_mel', '${STUDIO}', 'p_binned', 'b'), ('u_gus:p_shared', 'u_gus', '${STUDIO}', 'p_shared', 'a')`,
    );
  },

  // A token made by hand before tools could connect themselves (0034).
  "0033": async (q) => {
    await q(
      `INSERT INTO app.api_token (id, workspace_id, user_id, name, level, hash, prefix, created_at) VALUES ('tok_0123456789abcdef', '${STUDIO}', 'u_mel', 'By hand', 'read', ${hash32("01")}, 'fw_abcdef', '2026-12-14T10:00:00Z')`,
    );
  },

  // Templates, AI with its costs, chat's edits and connected tools.
  "0034": async (q) => {
    await q(`INSERT INTO app.template_request (user_id, request_id, workspace_id, template, destination, page_id) VALUES ('u_mel', 'req_0123456789abcdef', '${STUDIO}', 'notes', 'top', 'p_m2')`);
    await q(`UPDATE app.ai_setting SET ai_enabled = true, mode = 'openai-key', sealed_key = ${hash32("ab")}, key_hint = 'wxyz', updated_by = 'u_olu' WHERE workspace_id = '${STUDIO}'`);
    await q(
      `INSERT INTO app.ai_usage (workspace_id, user_id, month, feature, mode, model, state, reserved_micros, charged_micros, settled_at) VALUES
         ('${STUDIO}', 'u_mel', '2026-12-01', 'inline', 'managed', 'a-model', 'settled', 900, 400, '2026-12-14T10:00:00Z'), ('${STUDIO}', 'u_mel', '2026-12-01', 'chat', 'managed', 'a-model', 'reserved', 700, NULL, NULL),
         ('${STUDIO}', NULL, '2026-12-01', 'chat', 'openai-key', 'another', 'charged', 0, 0, '2026-12-14T10:00:00Z')`,
    );
    await q("INSERT INTO app.ai_month_total (month, micros) VALUES ('2026-12-01', 1100)");
    await q(`INSERT INTO app.agent_action (id, workspace_id, user_id, via, key, action, page_id) VALUES ('g_1', '${STUDIO}', 'u_mel', 'chat', 'k', 'trash_row', 'r_empty')`);
    await q(`INSERT INTO app.notification (id, user_id, workspace_id, kind) VALUES ('n_ai', 'u_olu', '${STUDIO}', 'ai_limit')`);
    await q("INSERT INTO app.oauth_client (id, name, redirect_uris, registered_from) VALUES ('cli_0123456789abcdef', 'A tool', '{http://localhost/cb}', '10.0.0.1')");
    await q(
      `INSERT INTO app.api_token (id, workspace_id, user_id, name, level, hash, prefix, client_kind, client_id, registered_client, created_at, expires_at) VALUES
         ('tok_fedcba9876543210', '${STUDIO}', 'u_mel', 'A tool', 'write', NULL, NULL, 'registered', 'cli_0123456789abcdef', 'cli_0123456789abcdef', '2026-12-14T10:00:00Z', '2027-01-14T10:00:00Z')`,
    );
    await q(
      `INSERT INTO app.oauth_grant_token (id, connection, access_hash, access_expires, refresh_hash, refresh_expires, created_at) VALUES
         ('ogt_0123456789abcdef', 'tok_fedcba9876543210', ${hash32("02")}, '2026-12-14T11:00:00Z', ${hash32("03")}, '2027-01-14T10:00:00Z', '2026-12-14T10:00:00Z')`,
    );
  },

  // Plans and payment, a workspace waiting to be deleted, scans, terms, an export.
  "0047": async (q) => {
    await q("INSERT INTO app.workspace (id, name, deleted_at, deleted_by) VALUES ('w_closing', 'Closing', '2026-12-18T10:00:00Z', 'u_ann')");
    await q("INSERT INTO app.workspace_member (workspace_id, user_id, role, removed_at, removed_reason) VALUES ('w_closing', 'u_ann', 'owner', '2026-12-18T10:00:00Z', 'workspace_deleted')");
    await q(`INSERT INTO app.billing_customer (workspace_id, customer_id) VALUES ('${STUDIO}', 'cus_madeup')`);
    await q(`UPDATE app.workspace_plan SET source = 'stripe', comped_until = NULL, stripe_status = 'active', period_end = '2027-01-16T10:00:00Z', subscription_id = 'sub_madeup' WHERE workspace_id = '${STUDIO}'`);
    await q(`INSERT INTO app.workspace_plan_change (workspace_id, plan, source, history_days, made_by) VALUES ('${STUDIO}', 'team', 'stripe', 365, 'stripe')`);
    await q("INSERT INTO app.stripe_event (id, type, done_at) VALUES ('evt_madeup', 'invoice.paid', now())");
    await q(`INSERT INTO app.file_scan (workspace_id, content_hash, verdict, scanned_at) VALUES ('${STUDIO}', '${hex("b")}', 'clean', '2026-12-18T10:00:00Z')`);
    await q("INSERT INTO meta.terms_acceptance (user_id, version) VALUES ('u_olu', '2026-12-19')");
    await q(`INSERT INTO app.export_job (id, workspace_id, created_by, scope, state, token, bytes, expires_at) VALUES ('x_0123456789abcdefghij_-', '${STUDIO}', 'u_olu', 'workspace', 'ready', '${"ab".repeat(16)}', 10, '2026-12-28T10:00:00Z')`);
  },
};

/** Every stop, oldest first. */
export const STOPS = Object.keys(SEEDS).sort();

/** Takes an empty database to a version or a stop, writing rows at each on the way, as a server updated along with them. */
export async function growTo(pool: pg.Pool, to: string): Promise<void> {
  const last = VERSIONS[to as Version] ?? to;
  if (!STOPS.includes(last)) throw new Error(`no server's rows for ${to}`);
  const all = readMigrations();
  for (const stop of STOPS.filter((s) => s <= last)) {
    await migrate(
      pool,
      all.filter((m) => m.id.slice(0, 4) <= stop),
    );
    await SEEDS[stop]!((sql, values) => pool.query(sql, values));
  }
}

/** Every row of the product's tables: `schema.table`, then the row's key, then its columns. */
export type Contents = Map<string, Map<string, Record<string, unknown>>> & { columns: Set<string> };
const SCHEMAS = ["app", "auth", "page_bodies", "meta"];

type TableInfo = { name: string; key: string[] };
/** The product's tables, each with its primary key's columns, or none. */
export async function tablesOf(pool: pg.Pool): Promise<TableInfo[]> {
  const { rows } = await pool.query<TableInfo>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS name,
            COALESCE((SELECT array_agg(a.attname::text ORDER BY array_position(i.indkey::int[], a.attnum::int)) FROM pg_index i JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (i.indkey)
                      WHERE i.indrelid = c.oid AND i.indisprimary), '{}') AS key
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname = ANY ($1) ORDER BY 1`,
    [SCHEMAS],
  );
  return rows;
}

export async function contents(pool: pg.Pool): Promise<Contents> {
  const { rows: columns } = await pool.query<{ name: string }>("SELECT format('%I.%I.%s', table_schema, table_name, column_name) AS name FROM information_schema.columns WHERE table_schema = ANY ($1)", [SCHEMAS]);
  // Columns apart from rows, so one lost from an empty table shows too.
  const all: Contents = Object.assign(new Map(), { columns: new Set(columns.map((c) => c.name)) });
  for (const { name, key } of await tablesOf(pool)) {
    const { rows } = await pool.query<{ row: Record<string, unknown> }>(`SELECT to_jsonb(t) AS row FROM ${name} t`);
    all.set(name, new Map(rows.map(({ row }) => [key.length === 0 ? JSON.stringify(row) : key.map((k) => String(row[k])).join("|"), row])));
  }
  return all;
}

/**
 * What `before` held that `after` doesn't, one line for each table, column or row gone and each value changed. What an
 * upgrade adds is in `added`.
 */
export function lost(before: Contents, after: Contents): string[] {
  const lines = new Set<string>();
  for (const column of before.columns) if (after.has(column.slice(0, column.lastIndexOf("."))) && !after.columns.has(column)) lines.add(`${column}: column gone`);
  for (const [table, rows] of before) {
    const now = after.get(table);
    if (now === undefined) {
      lines.add(`${table}: table gone`);
      continue;
    }
    for (const [key, row] of rows) {
      // A table without a key finds the row by what it held.
      const kept = now.get(key) ?? (key.startsWith("{") ? [...now.values()].find((r) => Object.entries(row).every(([c, v]) => JSON.stringify(r[c]) === JSON.stringify(v))) : undefined);
      if (kept === undefined) {
        lines.add(`${table} ${key}: row gone`);
        continue;
      }
      for (const [column, value] of Object.entries(row)) {
        if (column in kept && JSON.stringify(kept[column]) !== JSON.stringify(value)) lines.add(`${table} ${key}: ${column} was ${JSON.stringify(value)}, now ${JSON.stringify(kept[column])}`);
      }
    }
  }
  return [...lines].sort();
}

/** A time as how far from now it is when an upgrade could have worked it out from now, and otherwise as it is. */
function told(value: unknown): string {
  const at = typeof value === "string" && /^\d{4}-\d\d-\d\dT/.test(value) ? Date.parse(value) : Number.NaN;
  const days = (at - Date.now()) / 86_400_000;
  if (Math.abs(days) < 0.01) return "now";
  if (days > 360 && days < 370) return "a year from now";
  if (typeof value === "string" && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)) return "an id";
  return JSON.stringify(value);
}

/**
 * What an upgrade gave to work that was there before: each value in a column it added to a row, and in a row it made,
 * with how many rows have it. A made row's key is left out, and so is the record of the migrations themselves.
 */
export function added(before: Contents, after: Contents): string[] {
  const counts = new Map<string, number>();
  for (const [table, rows] of after) {
    if (table === "meta.migration") continue;
    for (const [key, row] of rows) {
      // Without a key, there's no telling which row was there before; `lost` finds those by what they hold.
      if (key.startsWith("{")) continue;
      const old = before.get(table)?.get(key);
      for (const [column, value] of Object.entries(row)) {
        if (old !== undefined ? column in old : key.split("|").includes(String(value))) continue;
        const line = `${table}${old === undefined ? " (a new row)" : ""} ${column} = ${told(value)}`;
        counts.set(line, (counts.get(line) ?? 0) + 1);
      }
    }
  }
  return [...counts].map(([line, n]) => `${line} (${n})`).sort();
}
