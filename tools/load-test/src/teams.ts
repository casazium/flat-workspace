import { createHmac, randomBytes } from "node:crypto";
import { keyAfter } from "@workspace/schema/order";
import { Property } from "@workspace/schema";
import { storedBody } from "@workspace/sync/body";
import type pg from "pg";

/**
 * Teams that exist only to be simulated: made straight in the database, each with a workspace, five people already
 * signed in, pages and a database, and taken away again. Their ids and addresses are marked, and only what is marked is
 * ever deleted.
 */
export const MARK = "w_loadtest_";
export const MARK_EMAIL = "@load-test.invalid";

export type Row = { id: string; cells: Record<string, unknown> };
export type Person = { userId: string; name: string; cookie: string };
export type Team = { workspaceId: string; people: Person[]; pages: string[]; databaseId: string; numberId: string; rows: Row[] };

export type Size = { people: number; pages: number; blocks: number; rows: number };
/** A small team a few weeks in. */
export const SIZE: Size = { people: 5, pages: 30, blocks: 25, rows: 200 };
/** How long the made-up people stay signed in. */
export const SIGNED_IN_HOURS = 12;

const id = (prefix: string, bytes = 12) => `${prefix}${randomBytes(bytes).toString("base64url")}`;

/** The session cookie as Better Auth signs it: the token, a dot, and its HMAC under the server's secret. */
export function sessionCookie(token: string, secret: string, secure: boolean): string {
  const signature = createHmac("sha256", secret).update(token).digest("base64");
  return `${secure ? "__Secure-" : ""}better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
}

const SENTENCES = [
  "We agreed to send the first draft on Thursday and read it together on Friday.",
  "The supplier can deliver in two weeks if we confirm the amount today.",
  "Three customers asked for the same thing, so it moves to the top of the list.",
  "Costs are a little over the plan because of the extra print run.",
  "Next step: call the venue and ask about the large room.",
];

/** One page's words: a heading now and then, and paragraphs. */
export function body(blocks: number, start = 0): Uint8Array {
  const content = Array.from({ length: blocks }, (_, i) => {
    const text = SENTENCES[(start + i) % SENTENCES.length]!;
    const attrs = { id: id("b_") };
    return i % 8 === 0
      ? { type: "heading", attrs: { ...attrs, level: 2 }, content: [{ type: "text", text: text.slice(0, 24) }] }
      : { type: "paragraph", attrs, content: [{ type: "text", text }] };
  });
  return storedBody({ type: "doc", content });
}

async function makeTeam(client: pg.PoolClient, n: number, size: Size, secret: string, secure: boolean): Promise<Team> {
  const workspaceId = `${MARK}${randomBytes(12).toString("hex")}`;
  const people = Array.from({ length: size.people }, (_, i) => ({ userId: id("u_loadtest_"), name: `Test ${n + 1}-${i + 1}`, token: randomBytes(24).toString("base64url") }));
  await client.query("INSERT INTO app.workspace (id, name) VALUES ($1, $2)", [workspaceId, `Load test ${n + 1}`]);
  // A year, as the server emails owners whose plan ends within weeks (planNotices), and these addresses aren't real.
  await client.query("INSERT INTO app.workspace_plan (workspace_id, plan, source, comped_until) VALUES ($1, 'team', 'comped', now() + interval '1 year')", [workspaceId]);
  for (const [i, p] of people.entries()) {
    await client.query(`INSERT INTO auth."user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)`, [p.userId, p.name, `${p.userId.toLowerCase()}${MARK_EMAIL}`]);
    await client.query("INSERT INTO app.profile (user_id, name) VALUES ($1, $2)", [p.userId, p.name]);
    await client.query("INSERT INTO app.workspace_member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [workspaceId, p.userId, i === 0 ? "owner" : "member"]);
    await client.query(`INSERT INTO auth."session" (id, "expiresAt", token, "updatedAt", "userId") VALUES ($1, now() + make_interval(hours => $2), $3, now(), $4)`, [id("s_"), SIGNED_IN_HOURS, p.token, p.userId]);
  }

  const pages: string[] = [];
  let key: string | null = null;
  for (let i = 0; i < size.pages; i++) {
    key = keyAfter(key);
    const page = id("p_");
    // A few at the top, the rest under them, as a team's pages are.
    const parent = i < 5 ? null : pages[i % 5]!;
    await client.query("INSERT INTO app.page (id, workspace_id, parent_id, title, sort_key) VALUES ($1, $2, $3, $4, $5)", [page, workspaceId, parent, `Notes ${i + 1}`, key]);
    await client.query("INSERT INTO page_bodies.page_body (page_id, snapshot) VALUES ($1, $2)", [page, body(size.blocks, i)]);
    pages.push(page);
  }

  const databaseId = id("p");
  const numberId = id("p_", 16);
  const doneId = id("p_", 16);
  const properties = [
    { id: numberId, name: "Number", type: "number", format: "plain", version: 0, deletedAt: null },
    { id: doneId, name: "Done", type: "checkbox", version: 0, deletedAt: null },
  ];
  await client.query("INSERT INTO app.page (id, workspace_id, kind, title, sort_key) VALUES ($1, $2, 'database', 'Orders', $3)", [databaseId, workspaceId, keyAfter(key)]);
  let position: string | null = null;
  for (const property of properties) {
    position = keyAfter(position);
    await client.query("INSERT INTO app.database_property (id, database_id, workspace_id, scope, position, property) VALUES ($1, $2, $3, 'workspace', $4, $5)", [property.id, databaseId, workspaceId, position, JSON.stringify(Property.parse(property))]);
  }
  const view = { id: id("v"), databaseId, name: "Table", type: "table", filters: [], sorts: [], hiddenPropertyIds: [] };
  await client.query("INSERT INTO app.database_view (id, database_id, workspace_id, scope, position, view) VALUES ($1, $2, $3, 'workspace', $4, $5)", [view.id, databaseId, workspaceId, keyAfter(null), JSON.stringify(view)]);
  const rows: Row[] = [];
  let rowKey: string | null = null;
  for (let i = 0; i < size.rows; i++) {
    rowKey = keyAfter(rowKey);
    const row: Row = { id: id("p"), cells: { [numberId]: i, [doneId]: i % 3 === 0 } };
    await client.query("INSERT INTO app.page (id, workspace_id, parent_id, kind, title, sort_key) VALUES ($1, $2, $3, 'row', $4, $5)", [row.id, workspaceId, databaseId, `Order ${i + 1}`, rowKey]);
    await client.query("INSERT INTO app.row_values (id, database_id, workspace_id, scope, cells) VALUES ($1, $2, $3, 'workspace', $4)", [row.id, databaseId, workspaceId, JSON.stringify(row.cells)]);
    rows.push(row);
  }
  return { workspaceId, people: people.map(({ userId, name, token }) => ({ userId, name, cookie: sessionCookie(token, secret, secure) })), pages, databaseId, numberId, rows };
}

export type MakeOptions = { pool: pg.Pool; secret: string; secure: boolean; teams: number; size?: Size };

/** Makes the teams, each in a transaction of its own, so stopping partway leaves whole teams that `remove` finds. */
export async function makeTeams({ pool, secret, secure, teams, size = SIZE }: MakeOptions): Promise<Team[]> {
  if (!Number.isInteger(teams) || teams < 1 || teams > 2_000) throw new RangeError("make from 1 to 2000 teams");
  const made: Team[] = [];
  for (let n = 0; n < teams; n++) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      made.push(await makeTeam(client, n, size, secret, secure));
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }
  return made;
}

/**
 * Deletes every marked workspace and account, and nothing else. Says how many of each. A workspace must also have only
 * made-up people in it: an id can be chosen by whoever makes a workspace, and someone real may have been invited. Such a
 * workspace is kept, with its made-up people, so that it doesn't lose its owner, and is counted as kept.
 */
export async function removeTeams(pool: pg.Pool): Promise<{ workspaces: number; people: number; kept: number }> {
  // starts_with and right, not LIKE, whose underscores match anything.
  let workspaces = 0;
  for (;;) {
    // Some at a time, so no one transaction is large.
    const gone = await pool.query(
      `DELETE FROM app.workspace WHERE id IN (
         SELECT w.id FROM app.workspace w JOIN app.workspace_member m ON m.workspace_id = w.id JOIN auth."user" u ON u.id = m.user_id
          WHERE starts_with(w.id, $1) GROUP BY w.id HAVING bool_and(right(u.email, length($2)) = $2 AND starts_with(u.id, 'u_loadtest_')) LIMIT 10)`,
      [MARK, MARK_EMAIL],
    );
    if (gone.rowCount === 0) break;
    workspaces += gone.rowCount ?? 0;
  }
  const people = await pool.query(`DELETE FROM auth."user" WHERE right(email, length($1)) = $1 AND starts_with(id, 'u_loadtest_')
      AND NOT EXISTS (SELECT 1 FROM app.workspace_member m WHERE m.user_id = auth."user".id)`, [MARK_EMAIL]);
  const kept = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM app.workspace WHERE starts_with(id, $1)", [MARK]);
  return { workspaces, people: people.rowCount ?? 0, kept: kept.rows[0]!.n };
}
