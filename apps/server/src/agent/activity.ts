import type pg from "pg";

/** How long `app.agent_action` keeps what an agent did (docs/design/m6-ai-mcp.md, "Agent edits"; decision 0081). */
export const AGENT_ACTION_DAYS = 90;

/** Deletes agent actions older than AGENT_ACTION_DAYS, a batch at a time. Returns how many went. */
export async function pruneAgentActions(pool: pg.Pool, { batch = 10_000, days = AGENT_ACTION_DAYS } = {}): Promise<number> {
  let total = 0;
  for (;;) {
    const res = await pool.query("DELETE FROM app.agent_action WHERE id IN (SELECT id FROM app.agent_action WHERE at < now() - make_interval(days => $1) LIMIT $2)", [days, batch]);
    total += res.rowCount ?? 0;
    if ((res.rowCount ?? 0) < batch) return total;
  }
}
