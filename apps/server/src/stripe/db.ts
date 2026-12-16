import type pg from "pg";

/** What the billing modules share (M7 PRs 2 and 3; decisions 0089 and 0090): the customer map and the billing lock. */
export type Db = Pick<pg.ClientBase, "query">;

export async function customerOf(db: Db, workspaceId: string): Promise<string | null> {
  const { rows } = await db.query<{ customer_id: string }>("SELECT customer_id FROM app.billing_customer WHERE workspace_id = $1", [workspaceId]);
  return rows[0]?.customer_id ?? null;
}

export async function workspaceOfCustomer(db: Db, customerId: string): Promise<string | null> {
  const { rows } = await db.query<{ workspace_id: string }>("SELECT workspace_id FROM app.billing_customer WHERE customer_id = $1", [customerId]);
  return rows[0]?.workspace_id ?? null;
}

/** Runs `work` in a transaction holding the workspace's billing lock. */
export async function withBillingLock<T>(pool: pg.Pool, workspaceId: string, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('fw_billing:' || $1, 0))", [workspaceId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

