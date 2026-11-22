import type pg from "pg";
import { rowsVisibleTo } from "./db.ts";
import type { Backend, RowPatch } from "./engine.ts";
import type { Row } from "./seed.ts";

const EDITABLE = ["title", "status", "priority", "due_date", "assignee", "position"] as const;

/** The scenarios' view of the server: Postgres directly, bypassing any sync engine. */
export class PgBackend implements Backend {
  private readonly client: pg.Client;

  constructor(client: pg.Client) {
    this.client = client;
  }

  rowsVisibleTo(userId: string): Promise<Row[]> {
    return rowsVisibleTo(this.client, userId);
  }

  async row(id: string): Promise<Row | undefined> {
    const { rows } = await this.client.query<Row>(
      `SELECT id, workspace_id, database_id, title, status, priority, to_char(due_date, 'YYYY-MM-DD') AS due_date,
              assignee, position FROM db_row WHERE id = $1`,
      [id],
    );
    return rows[0];
  }

  async removeMember(workspaceId: string, userId: string): Promise<void> {
    await this.client.query("DELETE FROM member WHERE workspace_id = $1 AND user_id = $2", [workspaceId, userId]);
  }

  async addMember(workspaceId: string, userId: string): Promise<void> {
    await this.client.query("INSERT INTO member (workspace_id, user_id, role) VALUES ($1, $2, 'member') ON CONFLICT DO NOTHING", [
      workspaceId,
      userId,
    ]);
  }

  async updateRowDirect(id: string, patch: RowPatch): Promise<void> {
    const cols = EDITABLE.filter((c) => c in patch);
    if (cols.length === 0) return;
    const sets = cols.map((c, i) => `${c} = $${i + 2}`).join(", ");
    await this.client.query(`UPDATE db_row SET ${sets}, updated_at = now() WHERE id = $1`, [id, ...cols.map((c) => patch[c])]);
  }
}
