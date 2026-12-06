import pg from "pg";
import { generateRows, WORLD, type Row } from "./seed.ts";

/** Local spike database from docker-compose.yml. Override with DATABASE_URL (CI runs its own container). */
export const DEFAULT_DATABASE_URL = "postgres://spike:spike-local-only@127.0.0.1:54329/app";

export const databaseUrl = (env: NodeJS.ProcessEnv = process.env): string => env["DATABASE_URL"] ?? DEFAULT_DATABASE_URL;

export const connect = async (url = databaseUrl()): Promise<pg.Client> => {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
};

const COLUMNS = ["id", "workspace_id", "database_id", "title", "status", "priority", "due_date", "assignee", "position"] as const;
const TYPES = ["text", "text", "text", "text", "text", "int", "date", "text", "float8"] as const;

/** Insert rows in batches with one array parameter per column (fast, and immune to SQL injection). */
export async function insertRows(client: pg.Client, rows: readonly Row[], batchSize = 5_000): Promise<number> {
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new RangeError("batchSize must be a positive integer");
  const sql = `INSERT INTO db_row (${COLUMNS.join(", ")})
    SELECT * FROM unnest(${COLUMNS.map((_, i) => `$${i + 1}::${TYPES[i]}[]`).join(", ")})`;
  for (let start = 0; start < rows.length; start += batchSize) {
    const batch = rows.slice(start, start + batchSize);
    await client.query(
      sql,
      COLUMNS.map((c) => batch.map((r) => r[c])),
    );
  }
  return rows.length;
}

export type SeedCounts = { rowsA: number; rowsB: number };

/** Reset the spike database to the fixed world: ws-a with rowsA rows, ws-b with rowsB rows. */
export async function seed(client: pg.Client, { rowsA = 10_000, rowsB = 2_000 }: Partial<SeedCounts> = {}): Promise<SeedCounts> {
  await client.query("BEGIN");
  try {
    await client.query("TRUNCATE write_ledger, guest_page, page_share, page, db_row, member, workspace");
    for (const w of WORLD.workspaces) await client.query("INSERT INTO workspace (id, name) VALUES ($1, $2)", [w.id, w.name]);
    for (const m of WORLD.members) {
      await client.query("INSERT INTO member (workspace_id, user_id, role) VALUES ($1, $2, $3)", [m.workspace_id, m.user_id, m.role]);
    }
    await insertRows(client, generateRows({ workspaceId: "ws-a", databaseId: "db-a", count: rowsA, assignees: WORLD.assigneesA }));
    await insertRows(client, generateRows({ workspaceId: "ws-b", databaseId: "db-b", count: rowsB, assignees: WORLD.assigneesB, seed: 2 }));
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
  return { rowsA, rowsB };
}

/** Rows a user may read, straight from Postgres: the ground truth the engines are checked against. */
export async function rowsVisibleTo(client: pg.Client, userId: string): Promise<Row[]> {
  const { rows } = await client.query<Row>(
    `SELECT r.id, r.workspace_id, r.database_id, r.title, r.status, r.priority,
            to_char(r.due_date, 'YYYY-MM-DD') AS due_date, r.assignee, r.position
       FROM db_row r JOIN member m ON m.workspace_id = r.workspace_id
      WHERE m.user_id = $1
      ORDER BY r.id`,
    [userId],
  );
  return rows;
}
